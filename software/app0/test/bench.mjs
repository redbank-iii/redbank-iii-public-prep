// 画质基准：在 full55（NGC 2264）上跑我们的内核，和传统软件栈（A = Siril，B = Siril + GraXpert）做客观指标对比。
// 用法：node test/bench.mjs [--reuse] [--data test/full55] [--limit N] [--out 内核产物目录，默认 test/out/bench]
//   --reuse  复用上次 test/out/bench/ours_* 的结果，不重跑内核（只重算指标）
// 输出：test/out/bench.md（分数表）、test/out/bench.json、test/out/bench/crops_final.png、crops_linear.png
//       并追加一行到 test/out/bench-history.jsonl 做回归跟踪
import fs from "node:fs";
import path from "node:path";
import { execFileSync } from "node:child_process";
import { readFITSFile } from "./lib/fits.mjs";
import { readImage, encodePNG } from "./lib/png.mjs";
import * as S from "./lib/stars.mjs";
import * as M from "./lib/metrics.mjs";
import { drawText } from "./lib/font.mjs";

const HERE = path.dirname(new URL(import.meta.url).pathname);
const APP = path.dirname(HERE);
const AT = path.resolve(APP, "../astro-trial");
const args = process.argv.slice(2);
const arg = (k, d) => { const i = args.indexOf(k); return i >= 0 ? args[i + 1] : d; };
const DATA = path.resolve(arg("--data", path.join(HERE, "full55")));
const OUT = path.join(HERE, "out"), BOUT = path.resolve(arg("--out", path.join(OUT, "bench")));
fs.mkdirSync(BOUT, { recursive: true });
const log = (...a) => console.log("[bench]", ...a);

// ---------- 1. 跑我们的内核（独立子进程，测耗时和峰值内存） ----------
function reusable() {
  try {
    const m = JSON.parse(fs.readFileSync(path.join(BOUT, "ours_meta.json"), "utf8"));
    if (!m.files) return false;
    for (const [f, st] of Object.entries(m.files)) { const now = fs.statSync(path.join(BOUT, f)); if (now.size !== st.size || Math.abs(now.mtimeMs - st.mtimeMs) > 1) { log(`${f} 已被其他进程改写，重跑内核`); return false; } }
    return true;
  } catch { return false; }
}
if (!args.includes("--reuse") || !reusable()) {
  log("运行内核 …", DATA);
  const a = [path.join(HERE, "run-ours.mjs"), DATA, BOUT]; if (arg("--limit")) a.push(arg("--limit"));
  execFileSync(process.execPath, a, { stdio: "inherit", maxBuffer: 1 << 26 });
}
const meta = JSON.parse(fs.readFileSync(path.join(BOUT, "ours_meta.json"), "utf8"));
if (!meta.ok) { log("内核失败：", meta.error); }

// ---------- 2. 图像清单 ----------
const IMGS = [
  { id: "ours_lin", label: "我们（线性叠加）", kind: "linear", path: path.join(BOUT, "ours_linear.fits") },
  { id: "A_lin", label: "A Siril 叠加（线性）", kind: "linear", path: `${AT}/out/graxpert/ngc2264_stack.fits`, ref: true },
  { id: "A_pcc", label: "A Siril 去背景+PCC（线性）", kind: "linear", path: `${AT}/out/siril/ngc2264/ngc2264_2_pcc.fit` },
  { id: "B_bge", label: "B GraXpert 去背景（线性）", kind: "linear", path: `${AT}/out/graxpert/ngc2264_bge.fits` },
  { id: "B_dn", label: "B GraXpert 去背景+AI降噪（线性）", kind: "linear", path: `${AT}/out/graxpert/ngc2264_bge_dn.fits` },
  { id: "ours_fin", label: "我们（成片 PNG）", kind: "final", path: path.join(BOUT, "ours_final.png") },
  { id: "A_fin", label: "A Siril+PCC 成片", kind: "final", path: `${AT}/out/siril/ngc2264/ngc2264_4_pcc_final.jpg` },
  { id: "B_fin", label: "B GraXpert+降噪 成片", kind: "final", path: `${AT}/out/graxpert/ngc2264_bge_dn_view.jpg` },
].filter((im) => fs.existsSync(im.path) || (log("缺少文件，跳过：", im.path), false));

function loadImg(im) {
  if (im.kind === "linear") {
    const f = readFITSFile(im.path);
    return { w: f.w, h: f.h, planes: f.planes, hdr: f.hdr };
  }
  const b = readImage(im.path, path.join(OUT, "baseline"));
  const n = b.w * b.h, planes = [0, 1, 2].map(() => new Float32Array(n));
  for (let i = 0; i < n; i++) for (let c = 0; c < 3; c++) planes[c][i] = b.rgba[4 * i + c] / 255;
  return { w: b.w, h: b.h, planes };
}

// ---------- 3. 参考坐标系 R = Siril 线性叠加 ----------
const REF = IMGS.find((x) => x.ref);
const R = loadImg(REF); const LR = S.lum(R.planes);
const detR = S.detect(LR, R.w, R.h, { max: 3000 });
log(`参考 R：${R.w}×${R.h}，${detR.total} 颗星`);

// 第一遍：每张图找星 → 匹配到 R → 有效区
const info = {};
for (const im of IMGS) {
  const t0 = Date.now();
  const X = im === REF ? R : loadImg(im);
  const L = im === REF ? LR : S.lum(X.planes);
  let T, match;
  if (im === REF) { T = [1, 0, 0, 0, 1, 0]; match = { matched: detR.stars.length, rms: 0 }; }
  else {
    const det = S.detect(L, X.w, X.h, { max: 3000, k: im.kind === "final" ? 5 : 6 });
    match = S.matchStars(detR.stars, det.stars, { n: 40 });
    if (!match) { log(`✗ ${im.id} 无法与参考星匹配`); info[im.id] = { fail: "星点匹配失败" }; continue; }
    T = match.T;
  }
  const d = S.decompose(T);
  // 有效区：线性图里全 0 = 叠加没覆盖到；成片里纯黑可能是压暗的背景，只按四边黑边判定
  let vr;
  if (im.kind === "linear") vr = M.validRect(X.planes, X.w, X.h);
  else { const bb = M.blackBorder(M.lum01(X.planes), X.w, X.h); vr = { x0: bb.left, y0: bb.top, x1: X.w - 1 - bb.right, y1: X.h - 1 - bb.bottom }; }
  const Ti = S.invertA(T);
  const corners = [[vr.x0, vr.y0], [vr.x1, vr.y0], [vr.x0, vr.y1], [vr.x1, vr.y1]].map(([x, y]) => S.applyA(Ti, x, y));
  const xs = corners.map((c) => c[0]), ys = corners.map((c) => c[1]);
  // 轴对齐内接（旋转近 0 时等于映射后的矩形）
  const sx = [...xs].sort((a, b) => a - b), sy = [...ys].sort((a, b) => a - b);
  info[im.id] = { T, d, w: X.w, h: X.h, matched: match.matched, rms: match.rms, validR: { x0: sx[1], x1: sx[2], y0: sy[1], y1: sy[2] }, validX: vr };
  log(`${im.id}: ${X.w}×${X.h} 匹配 ${match.matched} 星 rms ${match.rms.toFixed(2)}px 缩放 ${d.scale.toFixed(4)} 旋转 ${d.rotationDeg.toFixed(3)}° 镜像 ${d.mirror} (${Date.now() - t0}ms)`);
}
const OK = IMGS.filter((im) => !info[im.id].fail);

// 共同有效区（R 坐标），内缩 24px
const common = { x0: -Infinity, y0: -Infinity, x1: Infinity, y1: Infinity };
for (const im of OK) { const v = info[im.id].validR; common.x0 = Math.max(common.x0, v.x0); common.y0 = Math.max(common.y0, v.y0); common.x1 = Math.min(common.x1, v.x1); common.y1 = Math.min(common.y1, v.y1); }
for (const k of ["x0", "y0"]) common[k] = Math.ceil(common[k] + 24);
for (const k of ["x1", "y1"]) common[k] = Math.floor(common[k] - 24);
log("共同有效区 R：", common);

// ---------- 4. 在 R 中定义测量区域 ----------
// 4a 背景格：128px 格子，按 R 亮度中值取最暗的 15%（至少 8 格）
const TILE = 128, tiles = [];
for (let y = common.y0; y + TILE <= common.y1; y += TILE) for (let x = common.x0; x + TILE <= common.x1; x += TILE) {
  const b = { x0: x, y0: y, x1: x + TILE - 1, y1: y + TILE - 1 };
  tiles.push({ ...b, med: S.robustStats(M.boxValues(LR, R.w, b, 4000)).med });
}
tiles.sort((a, b) => a.med - b.med);
const bgTiles = tiles.slice(0, Math.max(8, Math.round(tiles.length * 0.15)));
const coreTile = tiles[tiles.length - 1];
// 4b 16×12 网格；R 线性中值低于全体中位数的格子记为"背景格"
const GX = 16, GY = 12, cells = [];
for (let j = 0; j < GY; j++) for (let i = 0; i < GX; i++) {
  const c = { x0: Math.round(common.x0 + (i * (common.x1 - common.x0)) / GX), x1: Math.round(common.x0 + ((i + 1) * (common.x1 - common.x0)) / GX) - 1,
    y0: Math.round(common.y0 + (j * (common.y1 - common.y0)) / GY), y1: Math.round(common.y0 + ((j + 1) * (common.y1 - common.y0)) / GY) - 1 };
  c.med = S.robustStats(M.boxValues(LR, R.w, c, 4000)).med; cells.push(c);
}
const cellMed = S.medianOf(cells.map((c) => c.med));
for (const c of cells) c.isBg = c.med <= cellMed;
// "天空格"：R 线性中值最低的 15%（≈ 29 格），最接近没有星云的真实天空背景
const skyThr = S.pct(cells.map((c) => c.med), 0.15);
for (const c of cells) c.isSky = c.med <= skyThr;
// 4c 测星候选：R 中流量排名 30–1500、孤立（15px 内无其他星）、R 中非饱和
const all = detR.stars;
const cands = [];
for (let i = 30; i < Math.min(all.length, 1500); i++) {
  const s = all[i];
  if (s.x < common.x0 + 20 || s.x > common.x1 - 20 || s.y < common.y0 + 20 || s.y > common.y1 - 20) continue;
  if (all.some((o, j) => j !== i && Math.abs(o.x - s.x) < 15 && Math.abs(o.y - s.y) < 15)) continue;
  cands.push(s);
}
log(`背景格 ${bgTiles.length}，网格 ${cells.length}（背景格 ${cells.filter((c) => c.isBg).length}），测星候选 ${cands.length}`);

// ---------- 5. 第二遍：逐图测量 ----------
const res = {};
const BLOCK_R = 4; // 块噪声：4×4 R 像素面积
let fwhmRefMed = null;
const starTab = {}; // id → [{fwhmR, flux}]
for (const im of OK) {
  const t0 = Date.now();
  const I = info[im.id], X = im === REF ? R : loadImg(im), L = im === REF ? LR : S.lum(X.planes);
  const scale = I.d.scale, r = { label: im.label, kind: im.kind, w: X.w, h: X.h, scale, mirror: I.d.mirror, rotation: I.d.rotationDeg, matched: I.matched, rms: I.rms };
  if (im.kind === "linear") {
    const apR = 6; // R 像素孔径半径（≈ 2×FWHM）
    starTab[im.id] = M.starMeasures(L, X.w, X.h, I.T, cands, scale, apR);
    const blk = Math.round(BLOCK_R * scale);
    if (Math.abs(blk - BLOCK_R * scale) > 0.05) log(`注意：${im.id} 的块大小 ${BLOCK_R * scale} 非整数，取 ${blk}`);
    r.noise = M.bgNoise(L, X.w, X.h, I.T, bgTiles, blk);
    r.hotPerMpx = M.hotPixels(X.planes, X.w, X.h, I.validX);
    r.trails = M.satelliteTrails(L, X.w, X.h, I.validX);
  } else {
    r.flat = M.flatness(L, X.w, X.h, I.T, cells);
    r.neutral = M.bgNeutrality(X.planes, X.w, X.h, I.T, cells, "isBg");
    r.neutralSky = M.bgNeutrality(X.planes, X.w, X.h, I.T, cells, "isSky");
    r.starColor = M.starColors(X.planes, X.w, X.h, I.T, cands.slice(0, 600), 5, scale);
    r.border = M.blackBorder(L, X.w, X.h);
    r.lines = M.lineArtifacts(X.planes, X.w, X.h, { x0: I.validX.x0 + 2, y0: I.validX.y0 + 2, x1: I.validX.x1 - 2, y1: I.validX.y1 - 2 });
    delete r.flat.cells;
  }
  res[im.id] = r;
  log(`${im.id} 测量完成 (${Date.now() - t0}ms)`);
}

// 星点：只用在所有线性图里都测得到的星，保证同一批星
const linIds = OK.filter((im) => im.kind === "linear").map((im) => im.id);
const common_i = cands.map((_, i) => i).filter((i) => linIds.every((id) => starTab[id][i].fwhmR > 0 && starTab[id][i].flux > 0 && starTab[REF.id][i].flux > 0));
for (const id of linIds) {
  const t = starTab[id];
  res[id].fwhm = S.medianOf(common_i.map((i) => t[i].fwhmR));
  res[id].k = S.medianOf(common_i.map((i) => t[i].flux / starTab[REF.id][i].flux)); // 光度比例（相对 R）
  const n = res[id].noise;
  // 等面积噪声：σ/k 是"参考流量单位"的每像素噪声；再乘缩放 → 等效到 R 的 1 像素面积（白噪声假设）
  n.perPixel = n.sigma / res[id].k;
  n.equalArea = n.perPixel * res[id].scale;
  n.block = n.blockSigma / res[id].k; // 每 4×4 R 像素面积的噪声（参考流量单位）
  n.overSky = /lin$/.test(id) ? (n.sigma / n.sky) * res[id].scale : null; // 只对未去背景的叠加图有意义
}
fwhmRefMed = res[REF.id].fwhm;
// 配对比较（同一批星 / 同一批背景格），给出比值中位数和 bootstrap 95% 置信区间
for (const id of linIds) {
  res[id].fwhmCI = M.pairedRatioCI(common_i.map((i) => starTab[id][i].fwhmR), common_i.map((i) => starTab[REF.id][i].fwhmR));
  const a = res[id].noise.perTile.map((v) => (v == null ? null : v / res[id].k)), b = res[REF.id].noise.perTile.map((v) => (v == null ? null : v / res[REF.id].k));
  res[id].noiseCI = M.pairedRatioCI(a, b);
}
for (const id of linIds) delete res[id].noise.perTile;
for (const id of linIds) { res[id].noise.rel = res[id].noise.block / res[REF.id].noise.block; res[id].noise.relPix = res[id].noise.equalArea / res[REF.id].noise.equalArea; }
log(`共同测星 ${common_i.length} 颗`);

// ---------- 6. 对比裁剪图 ----------
// 显示方向以 B 成片为准（B 相对 R 若是镜像，就按 B 的方向翻转），每块 360×360 R 像素，各图按 T 双线性取样
const CROP = 360, flipY = info.B_fin && !info.B_fin.fail ? info.B_fin.d.mirror : true;
const darkTile = bgTiles[0];
const regions = [
  { name: "CORE", desc: "星云核心（R 中亮度中值最高的格子）", cx: (coreTile.x0 + coreTile.x1) / 2, cy: (coreTile.y0 + coreTile.y1) / 2 },
  { name: "BACKGROUND", desc: "暗背景（R 中亮度中值最低的格子）", cx: (darkTile.x0 + darkTile.x1) / 2, cy: (darkTile.y0 + darkTile.y1) / 2 },
  { name: "CORNER", desc: "边角（共同有效区按成片方向的左上角）", cx: common.x0 + CROP / 2, cy: flipY ? common.y1 - CROP / 2 : common.y0 + CROP / 2 },
];
for (const g of regions) { g.cx = Math.min(common.x1 - CROP / 2, Math.max(common.x0 + CROP / 2, g.cx)); g.cy = Math.min(common.y1 - CROP / 2, Math.max(common.y0 + CROP / 2, g.cy)); }

function renderGrid(cols, file, mapper) {
  const pad = 8, lab = 26, W = cols.length * CROP + (cols.length + 1) * pad, H = regions.length * (CROP + lab) + (regions.length + 1) * pad;
  const rgba = new Uint8Array(W * H * 4); for (let i = 3; i < rgba.length; i += 4) rgba[i] = 255;
  for (let ci = 0; ci < cols.length; ci++) {
    const im = cols[ci]; if (!im || info[im.id].fail) continue;
    const X = loadImg(im), T = info[im.id].T, map = mapper(im, X);
    for (let ri = 0; ri < regions.length; ri++) {
      const g = regions[ri], ox = pad + ci * (CROP + pad), oy = pad + ri * (CROP + lab + pad);
      drawText(rgba, W, ox, oy + 4, `${im.tag} ${g.name}`, 2, [200, 210, 255]);
      for (let y = 0; y < CROP; y++) for (let x = 0; x < CROP; x++) {
        const rx = g.cx - CROP / 2 + x, ry = flipY ? g.cy + CROP / 2 - y : g.cy - CROP / 2 + y;
        const [u, v] = S.applyA(T, rx, ry);
        const px = map(X.planes.map((p) => S.sample(p, X.w, X.h, u, v)));
        const o = ((oy + lab + y) * W + ox + x) * 4;
        for (let c = 0; c < 3; c++) rgba[o + c] = Math.max(0, Math.min(255, Math.round(px[c] * 255)));
      }
    }
  }
  fs.writeFileSync(file, encodePNG(W, H, rgba));
}
const byId = Object.fromEntries(IMGS.map((im) => [im.id, im]));
const tag = (id, t) => byId[id] && Object.assign(byId[id], { tag: t });
tag("ours_fin", "OURS"); tag("A_fin", "A SIRIL"); tag("B_fin", "B GRAXPERT");
tag("ours_lin", "OURS LIN"); tag("A_lin", "A STACK"); tag("B_dn", "B BGE+DN");
renderGrid([byId.ours_fin, byId.A_fin, byId.B_fin], path.join(BOUT, "crops_final.png"), () => (px) => (px.length === 1 ? [px[0], px[0], px[0]] : px));
// 线性图：统一物理标尺显示 —— 每通道减去该图背景格中值，除以光度比例 k，再用同一条 asinh 曲线（以 R 的背景 σ 为单位）
const sigR = res[REF.id].noise.sigma;
renderGrid([byId.ours_lin, byId.A_lin, byId.B_dn], path.join(BOUT, "crops_linear.png"), (im, X) => {
  const k = res[im.id].k, T = info[im.id].T;
  const sky = X.planes.map((p) => S.medianOf(bgTiles.map((t) => S.robustStats(M.boxValues(p, X.w, M.mapBox(T, t, X.w, X.h), 4000)).med)));
  const a = 3 * sigR, top = Math.asinh(400 * sigR / a);
  return (px) => { const o = px.map((v, c) => Math.asinh(Math.max(0, (v - sky[c]) / k) / a) / top); return o.length === 1 ? [o[0], o[0], o[0]] : o; };
});
log("裁剪对比图已写出");

// ---------- 7. 输出分数表 ----------
const f = (v, d = 2) => (v == null || !Number.isFinite(v) ? "—" : (+v).toFixed(d));
const ours = (id) => res[id] || {};
const lin = ["ours_lin", "A_lin", "A_pcc", "B_bge", "B_dn"].filter((id) => res[id]);
const fin = ["ours_fin", "A_fin", "B_fin"].filter((id) => res[id]);
const pass = (b) => (b == null ? "—" : b === "tie" ? "≈ 持平" : b === true || b === "pass" ? "✅" : "❌");
const ci = (c, d = 3) => (c ? `${c.median.toFixed(d)} [${c.lo.toFixed(d)}, ${c.hi.toFixed(d)}]` : "—");
const ol = ours("ours_lin"), of = ours("ours_fin"), al = ours("A_lin"), bf = ours("B_fin");
const verdict = {
  noise: M.judgeRatio(ol.noiseCI),
  fwhm: M.judgeRatio(ol.fwhmCI),
  flat: of.flat && bf.flat ? of.flat.rangeBg <= bf.flat.rangeBg : null,
  neutral: of.neutral ? of.neutral.rel < 2 : null,
  border: of.border ? of.border.max === 0 : null,
  lines: of.lines ? of.lines.rows + of.lines.cols === 0 : null,
  trails: ol.trails ? ol.trails.count === 0 : null,
  hot: ol.hotPerMpx != null && al.hotPerMpx != null ? ol.hotPerMpx <= al.hotPerMpx : null,
  // 全分辨率 = 像素尺度与传感器一致（不减半），且输出面积 ≥ 传感器的 95%（允许裁掉对齐后不完整的边缘）
  res: meta.w && ol.scale ? Math.abs(ol.scale - 1) < 0.01 && (meta.w * meta.h) / (R.w * R.h) >= 0.95 : null,
  orient: of.mirror != null && bf.mirror != null ? of.mirror === bf.mirror && Math.abs(of.rotation - bf.rotation) < 1 : null,
  time: meta.seconds != null ? meta.seconds <= 60 : null,
};
const L = [];
L.push(`# 画质基准报告（NGC 2264，${meta.counts?.lights ?? "?"} 亮场）`, "");
L.push(`生成时间：${new Date().toISOString()} · node ${process.version} · 内核 public/core.js · 数据 ${path.relative(APP, DATA)}`, "");
L.push("## 总览（对照 docs/SCORECARD.md）", "");
L.push("| 验收项 | 指标 | 我们 | A Siril | B GraXpert | 目标 | 判定 |", "|---|---|---|---|---|---|---|");
L.push(`| 背景噪声 | 4×4 R 像素块噪声 σ（相对 Siril 叠加=1，越小越好；我们一栏为逐格配对比值中位数 [95% CI]） | ${ci(ol.noiseCI, 2)} | 1.00 | ${f(ours("B_bge").noise?.rel)}（去背景） / ${f(ours("B_dn").noise?.rel)}（降噪后） | ≤ Siril 叠加 | ${pass(verdict.noise)} |`);
L.push(`| 星点锐度 | 中位 FWHM（R 像素 = 全分辨率；同一批 ${common_i.length} 颗星；括号内为逐星配对比值 [95% CI]） | ${f(ol.fwhm)}（${ci(ol.fwhmCI)}） | ${f(al.fwhm)} | ${f(ours("B_dn").fwhm)} | ≤ Siril 叠加 | ${pass(verdict.fwhm)} |`);
L.push(`| 背景平坦度 | 成片 16×12 网格中背景格的 p25 亮度极差（满幅 %；括号内为全网格） | ${f(of.flat?.rangeBg)} (${f(of.flat?.rangeAll)}) | ${f(ours("A_fin").flat?.rangeBg)} (${f(ours("A_fin").flat?.rangeAll)}) | ${f(bf.flat?.rangeBg)} (${f(bf.flat?.rangeAll)}) | ≤ B | ${pass(verdict.flat)} |`);
L.push(`| 背景色中性 | 成片背景格 RGB 中值相对差 (max−min)/mean %；括号内为最暗 15% 天空格的绝对色阶差（参考） | ${f(of.neutral?.rel)} (${f(of.neutralSky?.absLevels, 1)}) | ${f(ours("A_fin").neutral?.rel)} (${f(ours("A_fin").neutralSky?.absLevels, 1)}) | ${f(bf.neutral?.rel)} (${f(bf.neutralSky?.absLevels, 1)}) | < 2% | ${pass(verdict.neutral)} |`);
L.push(`| 星色 | 星晕绿色过量 %（0 = 无偏绿） / 色散布 % | ${f(of.starColor?.greenExcess, 1)} / ${f(of.starColor?.spread, 1)} | ${f(ours("A_fin").starColor?.greenExcess, 1)} / ${f(ours("A_fin").starColor?.spread, 1)} | ${f(bf.starColor?.greenExcess, 1)} / ${f(bf.starColor?.spread, 1)} | 偏绿≈0 | 参考 |`);
L.push(`| 伪影·黑边 | 成片四边黑边最大宽度 px | ${of.border?.max ?? "—"} | ${ours("A_fin").border?.max ?? "—"} | ${bf.border?.max ?? "—"} | 0 | ${pass(verdict.border)} |`);
L.push(`| 伪影·线条 | 成片异常行+列数 | ${of.lines ? of.lines.rows + of.lines.cols : "—"} | ${res.A_fin?.lines ? res.A_fin.lines.rows + res.A_fin.lines.cols : "—"} | ${bf.lines ? bf.lines.rows + bf.lines.cols : "—"} | 0 | ${pass(verdict.lines)} |`);
L.push(`| 伪影·卫星轨迹 | 线性叠加中检出的直线轨迹条数 | ${ol.trails?.count ?? "—"} | ${al.trails?.count ?? "—"} | ${ours("B_dn").trails?.count ?? "—"} | 0 | ${pass(verdict.trails)} |`);
L.push(`| 伪影·热像素 | 线性叠加孤立尖峰 / 百万像素 | ${f(ol.hotPerMpx, 1)} | ${f(al.hotPerMpx, 1)} | ${f(ours("B_dn").hotPerMpx, 1)} | ≤ Siril | ${pass(verdict.hot)} |`);
L.push(`| 分辨率 | 输出尺寸（像素尺度相对传感器；面积占传感器 %） | ${meta.w}×${meta.h}（${f(ol.scale, 3)}；${f((100 * meta.w * meta.h) / (R.w * R.h), 1)}%） | ${R.w}×${R.h} | ${res.B_dn?.w}×${res.B_dn?.h} | 尺度 1.00、面积 ≥ 95% | ${pass(verdict.res)} |`);
L.push(`| 朝向 | 成片相对 B 成片：镜像 / 旋转 | ${of.mirror != null && bf.mirror != null ? (of.mirror !== bf.mirror ? "上下镜像" : "一致") + ` / ${f(of.rotation - bf.rotation, 2)}°` : "—"} | ${res.A_fin && bf.mirror != null ? (res.A_fin.mirror !== bf.mirror ? "镜像" : "一致") : "—"} | 基准 | 一致 | ${pass(verdict.orient)} |`);
L.push(`| 速度 | 处理耗时（node，含读盘；内核自带 worker 多线程） | ${f(meta.seconds, 1)} s | 7.6 s 叠加* | +2 s 去背景 +6.7 min 降噪* | ≤ 60 s | ${pass(verdict.time)} |`);
L.push(`| 内存 | 峰值 RSS（node 子进程） | ${meta.maxRSS_MB} MB | 允许 9.7 GB* | — | 有上限 | 参考 |`);
L.push("", `\\* 引自 astro-trial/REPORT.md 与 Siril/GraXpert 日志，非本脚本测量；Siril 用 10 线程。我们的结果：用 ${meta.used}/${meta.counts?.lights} 张，剔除 ${meta.rejected}。主线程 load() 调用 ${meta.loadStats?.calls ?? 0} 次（其中区间读取 ${meta.loadStats?.ranged ?? 0} 次，共 ${((meta.loadStats?.bytes ?? 0) / 1e9).toFixed(2)} GB；内核的 worker 线程按 path 自行读盘，不计入）。峰值 RSS 含 worker 线程。`, "");

L.push("## 线性数据（线性对线性）", "");
L.push("| 图 | 尺寸 | 缩放(相对R) | 匹配星/rms | 光度比 k | 背景 σ(原生像素) | 块噪声 4×4R（R 流量单位） | 块噪声 相对 Siril | 单像素等面积 σ 相对 Siril | σ/天空（仅参考） | FWHM (R px) | 热像素/Mpx | 轨迹 |", "|---|---|---|---|---|---|---|---|---|---|---|---|---|");
for (const id of lin) {
  const r = res[id];
  L.push(`| ${r.label} | ${r.w}×${r.h} | ${f(r.scale, 4)}${r.mirror ? " 镜像" : ""} | ${r.matched}/${f(r.rms, 2)} | ${f(r.k, 4)} | ${r.noise.sigma.toExponential(3)} | ${r.noise.block.toExponential(3)} | ${f(r.noise.rel)} | ${f(r.noise.relPix)} | ${r.noise.overSky != null ? r.noise.overSky.toExponential(3) : "—"} | ${f(r.fwhm)} | ${f(r.hotPerMpx, 1)} | ${r.trails.count} |`);
}
L.push("", "## 成片（成片对成片）", "");
L.push("| 图 | 尺寸 | 缩放/镜像 | 平坦度 全网格 % | 平坦度 背景格 % | 背景格 RGB（8 位） | 背景中性 相对 % / 绝对色阶 | 星色 偏绿% / 偏青% / 散布% (n) | 黑边 上/下/左/右 px，近黑占比 | 异常行/列 |", "|---|---|---|---|---|---|---|---|---|---|");
for (const id of fin) {
  const r = res[id], sc = r.starColor;
  L.push(`| ${r.label} | ${r.w}×${r.h} | ${f(r.scale, 4)}${r.mirror ? " 镜像" : ""} | ${f(r.flat.rangeAll)} | ${f(r.flat.rangeBg)} | ${r.neutral.rgb.join(" / ")} | ${f(r.neutral.rel)} / ${f(r.neutral.absLevels, 1)} | ${f(sc.greenExcess, 1)} / ${f(sc.cyanCast, 1)} / ${f(sc.spread, 1)} (${sc.n}) | ${r.border.top}/${r.border.bottom}/${r.border.left}/${r.border.right}，${f(r.border.darkFrac, 2)}% | ${r.lines.rows}/${r.lines.cols}${r.lines.examples.length ? "（" + r.lines.examples.slice(0, 3).join("；") + "）" : ""} |`);
}
L.push("", "## 对齐与裁剪方法", "");
L.push(`- 参考坐标系 R = Siril 线性叠加 \`ngc2264_stack.fits\`（${R.w}×${R.h}，FITS 存储行序）。每张被测图独立找星（test/lib/stars.mjs，不依赖内核），用三角形相似不变量投票 + 两点 RANSAC（同时试镜像）+ 最近邻迭代仿射最小二乘，求 R→X 的仿射变换。各图的缩放、旋转、镜像、匹配星数和残差 rms 见上表。`);
L.push(`- 所有区域（背景格、16×12 网格、测星候选、裁剪框）都在 R 中定义，再映射到各图原生像素上测量——不对被测图重采样，避免插值平滑噪声或改变星点。`);
L.push(`- 共同有效区（所有图都有数据的 R 矩形，内缩 24px）：x ${common.x0}–${common.x1}，y ${common.y0}–${common.y1}。`);
L.push(`- 裁剪对比图按 B 成片的显示方向排列（${flipY ? "R 上下翻转" : "R 原方向"}），每块 ${CROP}×${CROP} R 像素，各图按变换双线性取样（我们的图若尺寸减半会被放大，所以会显得更软——这是真实差别）。`);
for (const g of regions) L.push(`  - ${g.name}：${g.desc}，中心 R(${Math.round(g.cx)}, ${Math.round(g.cy)})`);
L.push(`- 成片对比：\`test/out/bench/crops_final.png\`（列：我们 / A Siril+PCC / B GraXpert+降噪；各自原样显示）。`);
L.push(`- 线性对比：\`test/out/bench/crops_linear.png\`（列：我们线性 / Siril 叠加 / B 去背景+降噪线性；统一物理标尺：减各自背景、除以光度比 k、同一条 asinh 曲线，所以噪声和星点大小可直接目视比较）。`);
L.push("", "## 指标定义（摘要，详见 docs/TESTING.md）", "");
L.push("- 背景噪声（主指标=块噪声）：R 中 128px 格子按亮度中值取最暗 15% 作背景格；在每张图原生像素上把对应 4×4 R 像素面积的块求和，块和做 3σ 迭代剔除后取 1.4826×MAD，再除以光度比 k（同一批星孔径流量的中位比值）换成参考流量单位。块求和消除了去拜耳/配准插值造成的像素相关性，跨分辨率公平。辅助：单像素 σ/k×缩放（白噪声假设，插值图会偏乐观）。σ/天空 受各软件归一化改变天空基底影响（Siril 叠加的归一化会改变底电平），跨软件不可比，仅供参考。");
L.push("- FWHM：同一批孤立、非饱和、在所有线性图都可测的星，径向高斯拟合（ln I 对 r² 加权线性回归），换算到 R 像素。");
L.push("- 平坦度（判定用背景格）：成片 16×12 网格，每格亮度第 25 百分位（压低星点/星云），极差 = max−min，满幅百分比。判定只用\"背景格\"（R 线性中值低于中位数的 96 格），因为全网格极差主要由星云亮度决定、随拉伸强度变化，反映不了背景是否平；全网格值放括号里。");
L.push("- 背景中性：背景格（R 线性中值低于中位数的一半网格）内较暗一半像素的各通道中值 → 跨格中值，(max−min)/mean。注意 NGC 2264 满视场有暗弱 Hα，拉伸越狠背景格里星云越明显；括号里给最暗 15%\"天空格\"的绝对色阶差作参考（相对值在很暗的电平上被 JPEG 量化放大，不宜做判定）。");
L.push("- 星色：测星候选在成片里的星晕像素（亮度 0.2–0.92，避开饱和白核），减环形背景；偏绿 = G/((R+B)/2)−1 的中位数；散布 = (B−R)/(R+G+B) 的 16–84 百分位半宽。");
L.push("- 黑边：四边连续近黑（亮度<2/255 的像素过半）的行/列数。线条：逐行/列通道均值与 ±8 邻居中值之差 > max(3 色阶, 8×MAD)。");
L.push("- 卫星轨迹：线性图降采样到约 1000px、去星（致密亮斑）后 2.5σ 掩膜做 Hough，要求长度 > 200px、沿线填充率 > 50%。");
L.push("- 热像素：每通道孤立尖峰（> 背景 + 10σ、局部最大、8 邻域均值 < 峰高 25%）。插值叠加会把残留热像素抹成 2×2，本指标对插值图是下限。");
fs.writeFileSync(path.join(OUT, "bench.md"), L.join("\n") + "\n");
const summary = { time: new Date().toISOString(), meta: { seconds: meta.seconds, maxRSS_MB: meta.maxRSS_MB, w: meta.w, h: meta.h, used: meta.used, rejected: meta.rejected }, verdict, res, common, regions, nStars: common_i.length };
fs.writeFileSync(path.join(OUT, "bench.json"), JSON.stringify(summary, null, 1));
fs.appendFileSync(path.join(OUT, "bench-history.jsonl"), JSON.stringify({ time: summary.time, ...summary.meta, noiseRel: ol.noise?.rel, fwhm: ol.fwhm, flat: of.flat?.rangeAll, neutral: of.neutral?.rel, border: of.border?.max, trails: ol.trails?.count, verdict }) + "\n");
log("写出", path.join(OUT, "bench.md"));
const failed = Object.entries(verdict).filter(([, v]) => v === false || v === "fail").map(([k]) => k);
const passed = Object.values(verdict).filter((v) => v === true || v === "pass" || v === "tie").length;
console.log(`\n判定：通过 ${passed} 项，未通过 ${failed.length} 项（${failed.join(", ")}）`);
