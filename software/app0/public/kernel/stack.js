// 行带叠加：逐帧读取该行带对应的源行 → 校准 → cosmetic → 全分辨率去拜耳 → 局部归一化 → 双三次重采样
// → 所有帧到齐后逐像素做加权 sigma 裁剪合成。内存只与行带大小成正比。
import { readRows } from "./fits.js";
import { calibrateRows, cosmetic } from "./calib.js";
import { demosaic, DEMOSAIC_MARGIN, parsePattern } from "./debayer.js";
import { select } from "./stats.js";

export const EDGE = 6; // 源图四周这么宽的区域不采样（去拜耳边框不可靠）

// 一行上的背景网格值（网格描述半分辨率图像；全分辨率 x 映射 xh=(x-0.5)/2）
function gridRow(G, yFull, W, out, scaleCoords) {
  const { gw, gh, w, h, grid } = G;
  const yy = scaleCoords ? (yFull - 0.5) / 2 : yFull;
  let fy = (yy + 0.5) * gh / h - 0.5;
  if (fy < 0) fy = 0; else if (fy > gh - 1) fy = gh - 1;
  const y0 = gh < 2 ? 0 : Math.min(gh - 2, Math.floor(fy)), ay = gh < 2 ? 0 : fy - y0;
  // 先按列插值出一行网格值
  const col = new Float64Array(gw);
  for (let gx = 0; gx < gw; gx++) col[gx] = gh < 2 ? grid[gx] : grid[y0 * gw + gx] * (1 - ay) + grid[(y0 + 1) * gw + gx] * ay;
  for (let x = 0; x < W; x++) {
    const xx = scaleCoords ? (x - 0.5) / 2 : x;
    let fx = (xx + 0.5) * gw / w - 0.5;
    if (fx < 0) fx = 0; else if (fx > gw - 1) fx = gw - 1;
    if (gw < 2) { out[x] = col[0]; continue; }
    const x0 = Math.min(gw - 2, Math.floor(fx)), ax = fx - x0;
    out[x] = col[x0] * (1 - ax) + col[x0 + 1] * ax;
  }
}

// 插值核：Catmull-Rom（4 抽头）或 Lanczos-3（6 抽头，更锐）。w[j] 对应偏移 j-(K/2-1)
function kernelWeights(t, w, K) {
  if (K === 4) {
    const t2 = t * t, t3 = t2 * t;
    w[0] = 0.5 * (-t3 + 2 * t2 - t);
    w[1] = 0.5 * (3 * t3 - 5 * t2 + 2);
    w[2] = 0.5 * (-3 * t3 + 4 * t2 + t);
    w[3] = 0.5 * (t3 - t2);
    return;
  }
  // Lanczos-3
  let s = 0;
  for (let j = 0; j < 6; j++) {
    const x = j - 2 - t;
    let v;
    if (Math.abs(x) < 1e-9) v = 1;
    else if (Math.abs(x) >= 3) v = 0;
    else { const px = Math.PI * x; v = (3 * Math.sin(px) * Math.sin(px / 3)) / (px * px); }
    w[j] = v; s += v;
  }
  for (let j = 0; j < 6; j++) w[j] /= s;
}

// 热循环拆成小函数，便于 JIT 充分优化
function hpass6(S, tmp, w, k0, sx, to, xa, xb) {
  const w0 = w[0], w1 = w[1], w2 = w[2], w3 = w[3], w4 = w[4], w5 = w[5];
  for (let x = xa; x < xb; x++) {
    const k = k0 + sx * x;
    tmp[to + x] = w0 * S[k] + w1 * S[k + 1] + w2 * S[k + 2] + w3 * S[k + 3] + w4 * S[k + 4] + w5 * S[k + 5];
  }
}
function hpass4(S, tmp, w, k0, sx, to, xa, xb) {
  const w0 = w[0], w1 = w[1], w2 = w[2], w3 = w[3];
  for (let x = xa; x < xb; x++) {
    const k = k0 + sx * x;
    tmp[to + x] = w0 * S[k] + w1 * S[k + 1] + w2 * S[k + 2] + w3 * S[k + 3];
  }
}
// 纵向滤波 + 下限钳制（钳到最近 2×2 源像素的最小值，防止星点周围出现黑圈）
function vpass(S, tmp, O, w, K, BS, t0, ob, k0, sx, W, xa, xb) {
  const q0 = w[0], q1 = w[1], q2 = w[2], q3 = w[3], q4 = K === 6 ? w[4] : 0, q5 = K === 6 ? w[5] : 0;
  const B2 = 2 * BS, B3 = 3 * BS, B4 = K === 6 ? 4 * BS : 0, B5 = K === 6 ? 5 * BS : 0;
  for (let x = xa; x < xb; x++) {
    const t = t0 + x;
    const val = q0 * tmp[t] + q1 * tmp[t + BS] + q2 * tmp[t + B2] + q3 * tmp[t + B3] + q4 * tmp[t + B4] + q5 * tmp[t + B5];
    const k = k0 + sx * x;
    let m = S[k]; const m1 = S[k + 1], m2 = S[k + W], m3 = S[k + W + 1];
    if (m1 < m) m = m1; if (m2 < m) m = m2; if (m3 < m) m = m3;
    O[ob + x] = val < m ? m : val;
  }
}

// 把源区域（行 r0..r0+rh，宽 W，全帧高 H）按变换 T 重采样到输出行带 [y0,y1)
// src: 平面数组；out: 对应平面（长度 (y1-y0)*W），无效像素写 NaN。K：插值抽头数（4 或 6）
export function warpBand(src, W, H, r0, rh, T, y0, y1, out, K = 6) {
  const nb = y1 - y0, nc = src.length, h0 = K / 2 - 1; // 左侧抽头数
  const { a, b, c, d, e, f } = T;
  const uMin = EDGE, uMax = W - 1 - EDGE, vMin = Math.max(EDGE, r0 + h0), vMax = Math.min(H - 1 - EDGE, r0 + rh - 1 - K / 2);
  const sx = Math.abs(a) > 0.9 && Math.abs(b) < 0.05 ? (a > 0 ? 1 : -1) : 0;
  const sy = Math.abs(e) > 0.9 && Math.abs(d) < 0.05 ? (e > 0 ? 1 : -1) : 0;
  const wx = new Float64Array(K), wy = new Float64Array(K);
  for (const o of out) o.fill(NaN);
  if (sx && sy) {
    // 近似平移（或 180° 翻转）：分块常数小数位移，可分离插值
    const dev = Math.max(Math.abs(a - sx) + Math.abs(b), Math.abs(d) + Math.abs(e - sy));
    let BS = 128;
    while (BS > 8 && dev * BS > 0.06) BS >>= 1;
    const BH = Math.min(nb, BS);
    const tmp = new Float64Array((BH + K) * BS);
    for (let by0 = y0; by0 < y1; by0 += BH) {
      const by1 = Math.min(y1, by0 + BH);
      for (let bx0 = 0; bx0 < W; bx0 += BS) {
        const bx1 = Math.min(W, bx0 + BS);
        const xc = (bx0 + bx1 - 1) / 2, yc = (by0 + by1 - 1) / 2;
        const uc = a * xc + b * yc + c, vc = d * xc + e * yc + f;
        const ox = uc - sx * xc, oy = vc - sy * yc;
        const fu = Math.floor(ox) | 0, fv = Math.floor(oy) | 0;
        kernelWeights(ox - fu, wx, K); kernelWeights(oy - fv, wy, K);
        const ivA = sy > 0 ? sy * by0 + fv : sy * (by1 - 1) + fv;
        const ivB = sy > 0 ? sy * (by1 - 1) + fv : sy * by0 + fv;
        const rA = ivA - h0, rB = ivB + K / 2;
        let xa = bx1, xb = bx1;
        for (let x = bx0; x < bx1; x++) { const u = sx * x + ox; if (u >= uMin && u <= uMax) { xa = x; break; } }
        for (let x = bx1 - 1; x >= xa; x--) { const u = sx * x + ox; if (u >= uMin && u <= uMax) { xb = x + 1; break; } }
        if (xa >= xb) continue;
        for (let ch = 0; ch < nc; ch++) {
          const S = src[ch], O = out[ch];
          for (let r = rA; r <= rB; r++) {
            const rr = r - r0;
            if (rr < 0 || rr >= rh) continue;
            const base = rr * W - h0, to = (r - rA) * BS - bx0;
            if (K === 6) hpass6(S, tmp, wx, base + fu, sx, to, xa, xb);
            else hpass4(S, tmp, wx, base + fu, sx, to, xa, xb);
          }
          // 纵向滤波 + 下限钳制（钳到最近 2×2 源像素的最小值，防止星点周围出现黑圈）
          for (let y = by0; y < by1; y++) {
            const v = sy * y + oy;
            if (v < vMin || v > vMax) continue;
            const iv = sy * y + fv, t0 = (iv - h0 - rA) * BS - bx0, ob = (y - y0) * W, sb = (iv - r0) * W;
            vpass(S, tmp, O, wy, K, BS, t0, ob, sb + fu, sx, W, xa, xb);
          }
        }
      }
    }
  } else {
    // 一般仿射：逐像素 K×K
    for (let y = y0; y < y1; y++) {
      const ob = (y - y0) * W;
      for (let x = 0; x < W; x++) {
        const u = a * x + b * y + c, v = d * x + e * y + f;
        if (u < uMin || u > uMax || v < vMin || v > vMax) continue;
        const iu = Math.floor(u), iv = Math.floor(v);
        kernelWeights(u - iu, wx, K); kernelWeights(v - iv, wy, K);
        const k0 = (iv - r0) * W + iu;
        for (let ch = 0; ch < nc; ch++) {
          const S = src[ch];
          let s = 0;
          for (let j = 0; j < K; j++) {
            const kr = k0 + (j - h0) * W - h0;
            let rs = 0;
            for (let i = 0; i < K; i++) rs += wx[i] * S[kr + i];
            s += wy[j] * rs;
          }
          let m = S[k0]; const m1 = S[k0 + 1], m2 = S[k0 + W], m3 = S[k0 + W + 1];
          if (m1 < m) m = m1; if (m2 < m) m = m2; if (m3 < m) m = m3;
          out[ch][ob + x] = s < m ? m : s;
        }
      }
    }
  }
}

// 输出行带 [y0,y1) 在某帧中需要的源行范围
export function sourceRows(T, W, H, y0, y1) {
  let vmin = Infinity, vmax = -Infinity;
  for (const x of [0, W - 1]) for (const y of [y0, y1 - 1]) {
    const v = T.d * x + T.e * y + T.f;
    if (v < vmin) vmin = v; if (v > vmax) vmax = v;
  }
  const s0 = Math.max(0, Math.floor(vmin) - 4), s1 = Math.min(H, Math.ceil(vmax) + 5);
  return s0 < s1 ? [s0, s1] : null;
}

// 去拜耳前按星点颜色做预白平衡（让星点接近中性，色差插值的假设才成立），去拜耳后再还原
export function demosaicWB(raw, W, rh, r0, ctx) {
  const fc = parsePattern(ctx.pattern, ctx.ox, ctx.oy + r0);
  // 同时除以噪声单位，使去拜耳内部的防零常数与数据的绝对尺度无关
  const u = ctx.unit > 0 ? ctx.unit : 1;
  const g = (ctx.cfaGain || [1, 1, 1]).map((v) => v / u);
  if (g[0] !== 1 || g[1] !== 1 || g[2] !== 1) {
    for (let y = 0; y < rh; y++) {
      const o = y * W;
      for (let x = 0; x < W; x++) raw[o + x] *= g[fc[(y & 1) * 2 + (x & 1)]];
    }
  }
  const planes = ctx.demosaic === "bilinear" ? bilinear(raw, W, rh, fc) : demosaic(raw, W, rh, fc, null, { lap: ctx.lap, adaptive: ctx.adaptiveDemosaic === false ? null : (ctx.adaptiveDemosaic || {}) });
  if (ctx.chromaSmooth) chromaSmooth(planes, W, rh, ctx.chromaSmooth | 0 || 1);
  for (let c = 0; c < 3; c++) if (g[c] !== 1) { const P = planes[c], k = 1 / g[c]; for (let i = 0; i < P.length; i++) P[i] *= k; }
  return planes;
}

// 读取并准备一帧的源区域（校准、cosmetic、去拜耳、局部归一化）
export async function prepareRegion(ctx, fr, load, s0, s1) {
  const { w: W, h: H } = ctx;
  const M = ctx.fc ? DEMOSAIC_MARGIN : 2;
  let r0 = Math.max(0, s0 - M), r1 = Math.min(H, s1 + M);
  if (ctx.fc && (r0 & 1)) r0--;
  const rh = r1 - r0;
  let planes, fixed = 0;
  if (ctx.nPlanes === 3) {
    // 已去拜耳的 RGB：三个平面分别读取（不做 CFA 校准）
    planes = [];
    for (let p = 0; p < 3; p++) {
      const pl = await readRows(fr.item, load, fr.info, r0, rh, p);
      fixed += cosmetic(pl, W, r0, rh, null, fr.sigma, false);
      planes.push(pl);
    }
  } else {
    const raw = await readRows(fr.item, load, fr.info, r0, rh, 0);
    calibrateRows(raw, r0, rh, ctx, fr.cal | 0);
    const gains = ctx.fc && ctx.cfaGain ? [0, 1, 2, 3].map((p) => ctx.cfaGain[ctx.fc[p]]) : null;
    fixed = cosmetic(raw, W, r0, rh, ctx.defects, fr.sigma, !!ctx.fc, { k: fr.dynK, gains });
    planes = ctx.fc ? demosaicWB(raw, W, rh, r0, ctx) : [raw];
  }
  // 局部归一化：v' = s*(v - B_f(x,y))，B_f 为该帧自己的背景网格（半分辨率坐标）
  const row = new Float32Array(W);
  for (let ch = 0; ch < planes.length; ch++) {
    const P = planes[ch], G = fr.bg[ch], s = fr.scale;
    for (let y = r0; y < r1; y++) {
      gridRow(G, y, W, row, !!ctx.fc);
      const o = (y - r0) * W;
      for (let x = 0; x < W; x++) P[o + x] = s * (P[o + x] - row[x]);
    }
  }
  return { planes, r0, rh, fixed };
}

// 加权 sigma 裁剪合成单个像素。v、w：长度 n 的样本与权重；返回 [均值, 剔除数, 权重和]
const sv = new Float64Array(8192), sd = new Float64Array(8192);
function combinePixel(v, w, n, floorSigma, kl, kh, res) {
  if (n === 0) { res[0] = NaN; res[1] = 0; res[2] = 0; return; }
  if (n > 3 && floorSigma > 0) {
    // 快速路径：所有样本都落在 加权均值 ± k×(单帧噪声) 内（背景里绝大多数像素如此）→ 没有离群值，直接取加权均值
    let s = 0, ws = 0;
    for (let i = 0; i < n; i++) { s += w[i] * v[i]; ws += w[i]; }
    const mean = s / ws, sm = 2 * floorSigma, lo = mean - kl * sm, hi = mean + kh * sm;
    let ok = true;
    for (let i = 0; i < n; i++) { const x = v[i]; if (x < lo || x > hi) { ok = false; break; } }
    if (ok) { res[0] = mean; res[1] = 0; res[2] = ws; return; }
  }
  if (n <= 3) {
    let s = 0, ws = 0;
    for (let i = 0; i < n; i++) { s += w[i] * v[i]; ws += w[i]; }
    res[0] = s / ws; res[1] = 0; res[2] = ws; return;
  }
  for (let i = 0; i < n; i++) sv[i] = v[i];
  const m = n & 1 ? select(sv, n >> 1, 0, n - 1) : 0.5 * (select(sv, (n >> 1) - 1, 0, n - 1) + select(sv, n >> 1, 0, n - 1));
  for (let i = 0; i < n; i++) sd[i] = Math.abs(v[i] - m);
  let sig = 1.4826 * select(sd, n >> 1, 0, n - 1);
  if (sig < floorSigma) sig = floorSigma;
  // 第一轮：以中位数为中心
  let lo = m - kl * sig, hi = m + kh * sig;
  let s = 0, ws = 0, s2 = 0, cnt = 0;
  for (let i = 0; i < n; i++) { const x = v[i]; if (x >= lo && x <= hi) { s += w[i] * x; ws += w[i]; s2 += x * x; cnt++; } }
  if (cnt >= 4) {
    // 第二轮：以加权均值为中心，标准差取裁剪后样本的标准差（不低于下限）
    const mean = s / ws;
    let mu = 0; for (let i = 0; i < n; i++) { const x = v[i]; if (x >= lo && x <= hi) mu += x; }
    mu /= cnt;
    let sig2 = Math.sqrt(Math.max(0, s2 / cnt - mu * mu)) * 1.06;
    if (sig2 < floorSigma) sig2 = floorSigma;
    if (sig2 > sig) sig2 = sig;
    lo = mean - kl * sig2; hi = mean + kh * sig2;
    s = 0; ws = 0; cnt = 0;
    for (let i = 0; i < n; i++) { const x = v[i]; if (x >= lo && x <= hi) { s += w[i] * x; ws += w[i]; cnt++; } }
  }
  if (!(ws > 0)) { res[0] = m; res[1] = n; res[2] = 0; return; }
  res[0] = s / ws; res[1] = n - cnt; res[2] = ws;
}

// 叠加一个行带。args: { y0, y1, frames, kl, kh, floorSigma:[3], reject }
export async function stackBand(ctx, args, load, signal) {
  const { y0, y1, frames, kl = 4, kh = 3, floorSigma, reject = true } = args;
  const { w: W, h: H } = ctx;
  const nc = ctx.fc || ctx.nPlanes === 3 ? 3 : 1;
  const np = (y1 - y0) * W, N = frames.length;
  const vals = new Float32Array(N * nc * np);
  let fixed = 0;
  for (let fi = 0; fi < N; fi++) {
    if (signal?.aborted) throw abortError();
    const fr = frames[fi];
    const rng = sourceRows(fr.T, W, H, y0, y1);
    const outs = [];
    for (let ch = 0; ch < nc; ch++) outs.push(vals.subarray((fi * nc + ch) * np, (fi * nc + ch + 1) * np));
    if (!rng) { for (const o of outs) o.fill(NaN); continue; }
    const reg = await prepareRegion(ctx, fr, load, rng[0], rng[1]);
    fixed += reg.fixed;
    warpBand(reg.planes, W, H, reg.r0, reg.rh, fr.T, y0, y1, outs, ctx.interp === "cubic" ? 4 : 6);
  }
  // 合成
  const out = [], cov = new Float32Array(np);
  for (let ch = 0; ch < nc; ch++) out.push(new Float32Array(np));
  const v = new Float64Array(N), wv = new Float64Array(N), res = new Float64Array(3);
  let totalW = 0; for (const fr of frames) totalW += fr.weight;
  let rejected = 0;
  for (let ch = 0; ch < nc; ch++) {
    const O = out[ch], fs = floorSigma ? floorSigma[ch] : 0;
    // 每通道各自的逆方差权重（天亮/月光时各通道噪声增长不同）；没有时用整帧权重
    const fw = frames.map((fr) => (fr.weightC ? fr.weightC[ch] : fr.weight));
    for (let p = 0; p < np; p++) {
      let n = 0;
      for (let fi = 0; fi < N; fi++) {
        const x = vals[(fi * nc + ch) * np + p];
        if (x === x) { v[n] = x; wv[n] = fw[fi]; n++; }
      }
      if (reject) combinePixel(v, wv, n, fs, kl, kh, res);
      else { let s = 0, ws = 0; for (let i = 0; i < n; i++) { s += wv[i] * v[i]; ws += wv[i]; } res[0] = n ? s / ws : NaN; res[1] = 0; res[2] = ws; }
      O[p] = res[0];
      rejected += res[1];
      if (ch === 0) {
        // 覆盖率：有效帧的（整帧）权重占比
        let ws = 0;
        for (let fi = 0; fi < N; fi++) if (vals[fi * nc * np + p] === vals[fi * nc * np + p]) ws += frames[fi].weight;
        cov[p] = ws / totalW;
      }
    }
  }
  return { y0, y1, planes: out, cov, rejected, fixed };
}

export function abortError() {
  const e = new Error("已取消");
  e.name = "AbortError";
  return e;
}

// 双线性去拜耳（对照/调试用）
export function bilinear(cfa, W, H, fc) {
  const out = [0, 1, 2].map(() => new Float32Array(W * H));
  for (let y = 0; y < H; y++) for (let x = 0; x < W; x++) {
    const s = [0, 0, 0], n = [0, 0, 0];
    for (let dy = -1; dy <= 1; dy++) { const yy = y + dy; if (yy < 0 || yy >= H) continue;
      for (let dx = -1; dx <= 1; dx++) { const xx = x + dx; if (xx < 0 || xx >= W) continue;
        const c = fc[(yy & 1) * 2 + (xx & 1)]; s[c] += cfa[yy * W + xx]; n[c]++; } }
    const i = y * W + x, own = fc[(y & 1) * 2 + (x & 1)];
    for (let c = 0; c < 3; c++) out[c][i] = c === own ? cfa[i] : s[c] / n[c];
  }
  return out;
}

// 色差盒式平滑（半径 r，(2r+1)² 窗口）：R/B 借用 G 的低噪声高频。预白平衡后星点色差≈0，不会产生色边。
// 原理同 RCD/色差类去拜耳的低通色差假设（色差在空间上比亮度平滑）。
export function chromaSmooth(planes, W, H, r = 1) {
  const G = planes[1], D = new Float32Array(W * H), T = new Float32Array(W * H);
  const k = 2 * r + 1, inv = 1 / k;
  for (const c of [0, 2]) {
    const P = planes[c];
    for (let i = 0; i < D.length; i++) D[i] = P[i] - G[i];
    for (let y = 0; y < H; y++) {
      const o = y * W;
      for (let x = 0; x < W; x++) {
        if (x < r || x >= W - r) { T[o + x] = D[o + x]; continue; }
        let s = 0; for (let j = -r; j <= r; j++) s += D[o + x + j];
        T[o + x] = s * inv;
      }
    }
    for (let y = r; y < H - r; y++) {
      const o = y * W;
      for (let x = 0; x < W; x++) {
        let s = 0; for (let j = -r; j <= r; j++) s += T[o + j * W + x];
        P[o + x] = G[o + x] + s * inv;
      }
    }
  }
}
