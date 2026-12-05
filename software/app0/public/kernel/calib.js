// 校准：主校准帧（分行带 + sigma 裁剪合成，内存有上限）、平场归一化、坏点表、逐帧校准与 cosmetic correction
import { readRows } from "./fits.js";
import { select } from "./stats.js";
export const DEF = {}; // 调试用阈值覆盖
if (typeof process !== "undefined" && process.env?.KDEF) Object.assign(DEF, JSON.parse(process.env.KDEF));

// 合成一个行带：items 的 [y0,y1) 行，按像素做 sigma 裁剪平均。
// scales: 每帧乘数（平场归一化用）；sub: 先减去的行带（偏置/平场暗场）；flips[f]：该帧行序与亮场相反，读对称行并倒序
export async function combineBand(items, infos, load, y0, y1, opts = {}) {
  const { scales = null, sub = null, plane = 0, flips = null } = opts;
  const W = infos[0].w, H = infos[0].h, n = (y1 - y0) * W, N = items.length;
  const stack = new Float32Array(N * n);
  for (let f = 0; f < N; f++) {
    let rows;
    if (flips && flips[f]) {
      const raw = await readRows(items[f], load, infos[f], H - y1, y1 - y0, plane);
      rows = new Float32Array(n);
      for (let r = 0; r < y1 - y0; r++) rows.set(raw.subarray((y1 - y0 - 1 - r) * W, (y1 - y0 - r) * W), r * W);
    } else rows = await readRows(items[f], load, infos[f], y0, y1 - y0, plane);
    const s = scales ? scales[f] : 1;
    const o = f * n;
    if (sub) for (let i = 0; i < n; i++) stack[o + i] = (rows[i] - sub[i]) * s;
    else if (s !== 1) for (let i = 0; i < n; i++) stack[o + i] = rows[i] * s;
    else stack.set(rows, o);
  }
  const out = new Float32Array(n);
  const v = new Float64Array(N);
  for (let i = 0; i < n; i++) {
    let m = 0;
    for (let f = 0; f < N; f++) { const x = stack[f * n + i]; if (x === x) v[m++] = x; }
    out[i] = m ? clippedMean(v, m) : NaN;
  }
  return out;
}

// 小样本 sigma 裁剪均值（中位数 + MAD，3σ，两轮）
const tmp = new Float64Array(4096);
export function clippedMean(v, N) {
  if (N <= 2) { let s = 0; for (let i = 0; i < N; i++) s += v[i]; return s / N; }
  if (N >= 8) {
    // 帧数足够时用均值/标准差迭代裁剪（无需排序，快很多；单个离群值的 z 分数可达 (N-1)/√N > 3）
    let lo = -Infinity, hi = Infinity, mean = 0;
    for (let it = 0; it < 3; it++) {
      let s = 0, s2 = 0, c = 0;
      for (let i = 0; i < N; i++) { const x = v[i]; if (x >= lo && x <= hi) { s += x; s2 += x * x; c++; } }
      if (!c) break;
      mean = s / c;
      const sd = Math.sqrt(Math.max(0, s2 / c - mean * mean));
      const nlo = mean - 3 * sd, nhi = mean + 3 * sd;
      if (!(sd > 0) || (nlo <= lo && nhi >= hi)) break;
      lo = nlo; hi = nhi;
    }
    return mean;
  }
  for (let i = 0; i < N; i++) tmp[i] = v[i];
  const m = select(tmp, N >> 1, 0, N - 1);
  for (let i = 0; i < N; i++) tmp[i] = Math.abs(v[i] - m);
  const sd = 1.4826 * select(tmp, N >> 1, 0, N - 1);
  if (!(sd > 0)) return m;
  let s = 0, c = 0;
  const lo = m - 3 * sd, hi = m + 3 * sd;
  for (let i = 0; i < N; i++) { const x = v[i]; if (x >= lo && x <= hi) { s += x; c++; } }
  return c ? s / c : m;
}

// 平场按拜耳格四个位置分别归一化到中位数 1（单色时整体归一化）。返回暗角指标：角落/中心亮度比（亮度最低的通道）
export function normalizeFlat(d, w, h, fc) {
  const groups = fc ? [[0, 0], [0, 1], [1, 0], [1, 1]] : [[0, 0]];
  const step = fc ? 2 : 1;
  let vig = 1;
  for (const [dy, dx] of groups) {
    const vals = [];
    const my = (h >> 3) & ~1, mx = (w >> 3) & ~1; // 偶数偏移，保持拜耳相位
    for (let y = dy + my; y < h - my; y += step * 3) for (let x = dx + mx; x < w - mx; x += step * 3) { const v = d[y * w + x]; if (v === v) vals.push(v); }
    const a = Float64Array.from(vals);
    const m = (a.length ? select(a, a.length >> 1) : 1) || 1;
    for (let y = dy; y < h; y += step) for (let x = dx; x < w; x += step) {
      const v = d[y * w + x] / m;
      d[y * w + x] = v > 0.05 && Number.isFinite(v) ? v : 1;
    }
    // 角落（四角 1/16 区域）中位数
    const cv = [];
    const cw = Math.max(2, w >> 4), ch = Math.max(2, h >> 4);
    for (const [x0, y0] of [[0, 0], [w - cw, 0], [0, h - ch], [w - cw, h - ch]]) for (let y = y0 + dy; y < y0 + ch; y += step * 2) for (let x = x0 + dx; x < x0 + cw; x += step * 2) cv.push(d[y * w + x]);
    if (cv.length) { const c = Float64Array.from(cv); vig = Math.min(vig, select(c, c.length >> 1)); }
  }
  return vig;
}

// 从主暗场（及平场）找坏点：热像素（暗场异常亮）、冷/死像素（平场异常暗）
// 返回排好序的 Uint32Array 像素索引
export function findDefects(dark, flat, w, h, fc) {
  const bad = new Uint8Array(w * h);
  const groups = fc ? [[0, 0], [0, 1], [1, 0], [1, 1]] : [[0, 0]];
  const step = fc ? 2 : 1;
  let nHot = 0, nCold = 0;
  if (dark) {
    for (const [dy, dx] of groups) {
      const vals = [];
      for (let y = dy; y < h; y += step * 4) for (let x = dx; x < w; x += step * 4) vals.push(dark[y * w + x]);
      const a = Float64Array.from(vals);
      const m = select(a, a.length >> 1);
      for (let i = 0; i < a.length; i++) a[i] = Math.abs(a[i] - m);
      let s = 1.4826 * select(a, a.length >> 1);
      if (!(s > 0)) { let t = 0; for (let i = 0; i < a.length; i++) t += a[i]; s = 1.25 * t / a.length || 1e-30; }
      // 热/温像素：暗电流比同色中位数高 5σ（主暗场噪声）以上，且最多标最亮的 1%。
      // 这些像素减暗后均值正确，但暗电流散粒噪声大；未抖动拍摄时还会形成固定图案，用邻域值替代更好
      const sorted = Float64Array.from(vals).sort();
      const thr = Math.max(m + (DEF.k ?? 5) * s, sorted[Math.floor(sorted.length * (DEF.q ?? 0.99))]);
      for (let y = dy; y < h; y += step) for (let x = dx; x < w; x += step) if (dark[y * w + x] > thr) { bad[y * w + x] = 1; nHot++; }
    }
  }
  if (flat) {
    // 平场已归一化：与同色局部中位数比，低于 50% 视为死像素
    for (let y = 2; y < h - 2; y++) for (let x = 2; x < w - 2; x++) {
      const i = y * w + x, v = flat[i];
      const nb = (flat[i - 2] + flat[i + 2] + flat[i - 2 * w] + flat[i + 2 * w]) * 0.25;
      if (v < 0.5 * nb) { if (!bad[i]) nCold++; bad[i] = 1; }
    }
  }
  const list = [];
  for (let i = 0; i < bad.length; i++) if (bad[i]) list.push(i);
  return { list: Uint32Array.from(list), nHot, nCold };
}

// 校准若干行（原地）：(raw − sub) / flat。sub 为该帧对应的校准组（主暗场 / 偏置 + 换算暗电流 / 偏置），
// ctx.subs[set]；flat 为按拜耳通道归一化的主平场
export function calibrateRows(raw, y0, nRows, ctx, set = 0) {
  const W = ctx.w, o = y0 * W, n = nRows * W;
  const sub = ctx.subs ? ctx.subs[set] || null : null, flat = ctx.flat;
  if (sub && flat) for (let i = 0; i < n; i++) raw[i] = (raw[i] - sub[o + i]) / flat[o + i];
  else if (sub) for (let i = 0; i < n; i++) raw[i] -= sub[o + i];
  else if (flat) for (let i = 0; i < n; i++) raw[i] /= flat[o + i];
  return raw;
}

// 同色 8 邻居（CFA 距离 2；单色距离 1）中位数
function nbMedian(a, i, W, d, buf) {
  buf[0] = a[i - d]; buf[1] = a[i + d]; buf[2] = a[i - d * W]; buf[3] = a[i + d * W];
  buf[4] = a[i - d * W - d]; buf[5] = a[i - d * W + d]; buf[6] = a[i + d * W - d]; buf[7] = a[i + d * W + d];
  // 8 个数的中位数（取第 4、5 个的均值）
  for (let p = 1; p < 8; p++) { const v = buf[p]; let q = p - 1; while (q >= 0 && buf[q] > v) { buf[q + 1] = buf[q]; q--; } buf[q + 1] = v; }
  return { med: 0.5 * (buf[3] + buf[4]), max: buf[7], min: buf[0] };
}

// cosmetic correction（原地）：坏点表 + 动态检测孤立的热/冷像素。
// cal 为行带数据，全局行号从 y0 开始。sigma：该帧背景噪声（ADU）。返回修正的像素数。
export function cosmetic(cal, W, y0, nRows, defects, sigma, isCFA, opt = {}) {
  const gains = opt.gains || null; // 拜耳四个位置的白平衡增益（星点颜色），用于让星点保护在不同颜色像素间可比
  const d = isCFA ? 2 : 1;
  const buf = new Float64Array(8);
  let fixed = 0;
  const yA = y0 + d, yB = y0 + nRows - d;
  // 1) 坏点表
  if (defects && defects.length) {
    const lo = (y0 + d) * W, hi = (y0 + nRows - d) * W;
    // 二分找起点
    let a = 0, b = defects.length;
    while (a < b) { const m = (a + b) >> 1; if (defects[m] < lo) a = m + 1; else b = m; }
    for (let k = a; k < defects.length && defects[k] < hi; k++) {
      const gi = defects[k], x = gi % W;
      if (x < d || x >= W - d) continue;
      const i = gi - y0 * W;
      cal[i] = nbMedian(cal, i, W, d, buf).med;
      fixed++;
    }
  }
  // 2) 动态：比同色邻居中位数高出 8σ，且比邻居最大值还高出很多（星点不会这样，因为星点覆盖多个像素）
  if (sigma > 0) {
    const thr = (opt.k ?? DEF.dyn ?? 8) * sigma;
    for (let y = yA; y < yB; y++) {
      const r = (y - y0) * W;
      for (let x = d; x < W - d; x++) {
        const i = r + x, v = cal[i];
        // 快速预筛：与左右同色比
        if (v - cal[i - d] < thr && v - cal[i + d] < thr && cal[i - d] - v < thr && cal[i + d] - v < thr) continue;
        const nb = nbMedian(cal, i, W, d, buf);
        const ex = v - nb.med;
        if (Math.abs(ex) <= thr) continue;
        // 星点保护：真实星点会同时抬高紧邻像素（距离 1），孤立坏点不会
        // 紧邻（距离 1，异色）与距离 3（异色）像素的差：真实星点（FWHM ≥ 1.5px）会抬高紧邻像素。
        // 先按星点颜色把异色像素换算到本色（窄带滤镜下 R/G/B 响应差很多，不换算会把亮星核心误判成热像素）
        let gN = 1, gF = 1;
        if (gains && isCFA) { const p = ((y & 1) << 1) | (x & 1); const own = gains[p]; gN = gains[p ^ 1] / own; gF = gN; }
        const nearH = 0.5 * (cal[i - 1] + cal[i + 1]) * gN, nearV = 0.5 * (cal[i - W] + cal[i + W]) * (gains && isCFA ? gains[(((y & 1) ^ 1) << 1) | (x & 1)] / gains[((y & 1) << 1) | (x & 1)] : 1);
        const near = 0.5 * (nearH + nearV);
        const far = x >= 3 && x < W - 3 && y - 3 >= y0 && y + 3 < y0 + nRows
          ? 0.5 * (0.5 * (cal[i - 3] + cal[i + 3]) * gF + 0.5 * (cal[i - 3 * W] + cal[i + 3 * W]) * (gains && isCFA ? gains[(((y & 1) ^ 1) << 1) | (x & 1)] / gains[((y & 1) << 1) | (x & 1)] : 1)) : near;
        const nearEx = near - far, tol = Math.max(0.1 * Math.abs(ex), 1.5 * sigma);
        if (ex > 0 && ex > 3 * (nb.max - nb.med) && nearEx < tol) { cal[i] = nb.med; fixed++; }
        else if (ex < 0 && -ex > 3 * (nb.med - nb.min) && -nearEx < tol) { cal[i] = nb.med; fixed++; }
      }
    }
  }
  return fixed;
}
