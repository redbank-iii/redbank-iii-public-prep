// 可在子 Worker 里并行执行的任务（纯函数：ctx + args + load → 结果）
import { readRows } from "./fits.js";
import { calibrateRows, cosmetic, combineBand } from "./calib.js";
import { superpixel, parsePattern } from "./debayer.js";
import { backgroundGrid, detectStars } from "./stars.js";
import { stackBand, demosaicWB } from "./stack.js";
import { select } from "./stats.js";

// 分析用：把非有限值（NaN/Inf，常见于裁切或坏列）替换为全帧中位数，避免干扰找星和统计
function sanitize(a) {
  let bad = 0;
  for (let i = 0; i < a.length; i++) if (!Number.isFinite(a[i])) bad++;
  if (!bad) return;
  const v = []; for (let i = 0; i < a.length; i += 7) if (Number.isFinite(a[i])) v.push(a[i]);
  const m = v.length ? select(Float64Array.from(v), v.length >> 1) : 0;
  for (let i = 0; i < a.length; i++) if (!Number.isFinite(a[i])) a[i] = m;
}

// 估计单像素噪声：同色相邻像素差的 MAD / √2（对星云、梯度不敏感）
function pixelNoise(cal, W, H, d) {
  const n = [];
  const step = Math.max(1, Math.floor((W * H) / 400000)) | 1;
  for (let i = d * W + d; i < W * (H - d) - d; i += step * d) {
    const x = i % W;
    if (x < d || x >= W - d) continue;
    n.push(cal[i] - cal[i + d]);
  }
  const a = Float64Array.from(n);
  const m = select(a, a.length >> 1);
  const dev = new Float64Array(a.length);
  for (let i = 0; i < a.length; i++) dev[i] = Math.abs(a[i] - m);
  let s = 1.4826 * select(dev, dev.length >> 1);
  if (!(s > 0)) { let t = 0; for (let i = 0; i < dev.length; i++) t += dev[i]; s = 1.2533 * t / dev.length; }
  // MAD 在整数（尤其 8 位）数据上是量化的；再用 3.5σ 裁剪后的标准差（连续量）精化，并按截断高斯修正
  for (let it = 0; it < 2 && s > 0; it++) {
    const lim = 3.5 * s;
    let q = 0, c = 0;
    for (let i = 0; i < a.length; i++) { const d = a[i] - m; if (d >= -lim && d <= lim) { q += d * d; c++; } }
    if (c > 10) s = Math.sqrt(q / c) / 0.9939; // 3.5σ 截断高斯的方差因子 0.98786 → σ 因子 0.9939
  }
  return s / Math.SQRT2;
}

// 分析一帧：校准、找星、背景网格、噪声
export async function analyze(ctx, { item, info, cal: cal0 = 0 }, load) {
  const { w: W, h: H } = ctx;
  if (info.w !== W || info.h !== H) return { error: `尺寸 ${info.w}×${info.h} 与其它帧（${W}×${H}）不一致` };
  let planes, half, isCFA = !!ctx.fc;
  if (ctx.nPlanes === 3) {
    planes = [];
    for (let p = 0; p < 3; p++) planes.push(await readRows(item, load, info, 0, H, p));
    const L = new Float32Array(W * H);
    for (const p of planes) sanitize(p);
    for (let i = 0; i < L.length; i++) L[i] = (planes[0][i] + planes[1][i] + planes[2][i]) / 3;
    half = { w: W, h: H, ch: planes, L };
  } else {
    const cal = await readRows(item, load, info, 0, H, 0);
    calibrateRows(cal, 0, H, ctx, cal0);
    sanitize(cal);
    cosmetic(cal, W, 0, H, ctx.defects, 0, isCFA);
    const sigmaPix = pixelNoise(cal, W, H, isCFA ? 2 : 1);
    if (isCFA) half = superpixel(cal, W, H, parsePattern(ctx.pattern, ctx.ox, ctx.oy));
    else half = { w: W, h: H, ch: [cal], L: cal };
    half.sigmaPix = sigmaPix;
  }
  const s = isCFA ? 2 : 1, off = isCFA ? 0.5 : 0;
  const bgL = backgroundGrid(half.L, half.w, half.h, 32);
  const det = detectStars(half.L, half.w, half.h, { bg: bgL, maxStars: 800 });
  // 饱和星（峰值接近全图最大值）：不参与流量比（透明度/归一化）估计
  let maxL = -Infinity; for (let i = 0; i < half.L.length; i++) { const v = half.L[i]; if (v > maxL) maxL = v; }
  const bgMed = select(Float64Array.from(bgL.grid), bgL.grid.length >> 1);
  const satThr = 0.85 * (maxL - bgMed);
  const stars = det.stars.map((st) => ({ x: st.x * s + off, y: st.y * s + off, flux: st.flux, fwhm: st.fwhm * s, round: st.round, sat: st.peak >= satThr }));
  const good = stars.filter((st) => st.round > 0.6).slice(0, 150).map((st) => st.fwhm);
  const fwhm = good.length ? select(Float64Array.from(good), good.length >> 1) : 0;
  const rounds = stars.slice(0, 150).map((st) => st.round);
  const round = rounds.length ? select(Float64Array.from(rounds), rounds.length >> 1) : 0;
  const bg = half.ch.map((p) => backgroundGrid(p, half.w, half.h, 32));
  // 星点颜色（超像素孔径测光，R/G、B/G 中位数）：用于去拜耳前的预白平衡
  let starColor = null;
  if (half.ch.length === 3) {
    const rg = [], bgr = [];
    let peakMax = 0; for (let i = 0; i < half.L.length; i += 3) if (half.L[i] > peakMax) peakMax = half.L[i];
    for (const st of det.stars.slice(0, 300)) {
      const x = Math.round(st.x), y = Math.round(st.y);
      if (x < 6 || y < 6 || x >= half.w - 6 || y >= half.h - 6) continue;
      const fl = [0, 0, 0];
      for (let c = 0; c < 3; c++) {
        const p = half.ch[c];
        let sum = 0, n = 0, bs = 0, nb = 0;
        for (let dy = -5; dy <= 5; dy++) for (let dx = -5; dx <= 5; dx++) {
          const d2 = dx * dx + dy * dy, v = p[(y + dy) * half.w + x + dx];
          if (d2 <= 9) { sum += v; n++; } else if (d2 >= 16) { bs += v; nb++; }
        }
        fl[c] = sum - n * bs / nb;
      }
      if (fl[0] > 0 && fl[1] > 0 && fl[2] > 0 && st.peak < 0.5 * peakMax) { rg.push(fl[0] / fl[1]); bgr.push(fl[2] / fl[1]); }
    }
    if (rg.length >= 10) starColor = [select(Float64Array.from(rg), rg.length >> 1), 1, select(Float64Array.from(bgr), bgr.length >> 1)];
  }
  const level = bg.map((g) => select(Float64Array.from(g.grid), g.grid.length >> 1));
  return {
    stars, total: det.total, fwhm, round, starColor,
    sigma: bg.map((g) => g.sigma), sigmaL: det.sigma, sigmaPix: half.sigmaPix ?? det.sigma,
    level, bg: bg.map((g) => ({ gw: g.gw, gh: g.gh, w: g.w, h: g.h, grid: g.grid })),
  };
}

export const TASKS = {
  async init(ctx, args) { for (const k of Object.keys(ctx)) delete ctx[k]; Object.assign(ctx, args); return true; },
  async setCtx(ctx, args) { Object.assign(ctx, args); return true; },
  async combineBand(ctx, a, load) { return combineBand(a.items, a.infos, load, a.y0, a.y1, { scales: a.scales, sub: a.sub, plane: a.plane || 0, flips: a.flips || null }); },
  analyze,
  async stackBand(ctx, a, load) { return stackBand(ctx, a, load); },
  // 逐帧校准结果（CFA/单色，原始几何，不配准）：L1 输出与校准正确性比对用
  async calibratedFrame(ctx, { item, info, cal = 0, cosmetic: cos = true }, load) {
    const { w: W, h: H } = ctx;
    const d = await readRows(item, load, info, 0, H, 0);
    calibrateRows(d, 0, H, ctx, cal);
    if (cos) cosmetic(d, W, 0, H, ctx.defects, 0, !!ctx.fc);
    return { data: d };
  },
};

// 结果里可转移的缓冲区
export function transferables(r, out = []) {
  if (!r || typeof r !== "object") return out;
  if (ArrayBuffer.isView(r)) { if (!out.includes(r.buffer)) out.push(r.buffer); return out; }
  if (Array.isArray(r)) { for (const x of r) transferables(x, out); return out; }
  for (const k in r) transferables(r[k], out);
  return out;
}

// 处理前预览：参考帧原始数据（不校准）去拜耳 + 自动拉伸，裁成与成片相同区域
import { demosaic } from "./debayer.js";
import { quickStretch, cropPlane } from "./post.js";
TASKS.previewFrame = async (ctx, { item, info, box }, load) => {
  const { w: W, h: H } = ctx;
  let planes;
  if (ctx.nPlanes === 3) {
    planes = [];
    for (let p = 0; p < 3; p++) planes.push(await readRows(item, load, info, 0, H, p));
  } else {
    const raw = await readRows(item, load, info, 0, H, 0);
    planes = ctx.fc ? demosaicWB(raw, W, H, 0, ctx) : [raw];
  }
  const cp = planes.map((p) => cropPlane(p, W, box));
  const w = box.x1 - box.x0, h = box.y1 - box.y0;
  return { w, h, rgba: quickStretch(cp, w, h, true) };
};
