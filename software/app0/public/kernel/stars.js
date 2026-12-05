// 背景网格、找星、星点测量
import { select } from "./stats.js";

// 背景网格：tile×tile 的块，sigma 裁剪中位数（只裁上侧，压住星点和亮星云）
// 返回 { gw, gh, tile, grid: Float32Array, sigma }（sigma 为全图背景噪声的中位估计）
export function backgroundGrid(p, w, h, tile = 32) {
  const gw = Math.max(1, Math.round(w / tile)), gh = Math.max(1, Math.round(h / tile));
  const grid = new Float32Array(gw * gh), sig = new Float64Array(gw * gh);
  const buf = new Float64Array(Math.ceil(w / gw + 1) * Math.ceil(h / gh + 1));
  for (let gy = 0; gy < gh; gy++) {
    const y0 = Math.floor((gy * h) / gh), y1 = Math.floor(((gy + 1) * h) / gh);
    for (let gx = 0; gx < gw; gx++) {
      const x0 = Math.floor((gx * w) / gw), x1 = Math.floor(((gx + 1) * w) / gw);
      let n = 0;
      const st = tile >= 24 ? 2 : 1; // 大格子隔点取样，统计量足够、速度快 4 倍
      for (let y = y0; y < y1; y += st) for (let x = x0; x < x1; x += st) { const v = p[y * w + x]; if (v === v) buf[n++] = v; }
      if (!n) { grid[gy * gw + gx] = NaN; continue; }
      let lo = 0, hi = n, med = 0, s = 0;
      for (let it = 0; it < 4; it++) {
        const m = hi - lo;
        // 当前子集 buf[lo..hi) 的中位数
        med = select(buf, lo + (m >> 1), lo, hi - 1);
        // MAD
        const dev = new Float64Array(m);
        for (let k = 0; k < m; k++) dev[k] = Math.abs(buf[lo + k] - med);
        s = 1.4826 * select(dev, m >> 1);
        if (!(s > 0)) break;
        // 剔除 > med + 2.5σ 和 < med - 4σ
        let j = lo;
        for (let k = lo; k < hi; k++) { const v = buf[k]; if (v <= med + 2.5 * s && v >= med - 4 * s) buf[j++] = v; }
        if (j === hi || j - lo < 16) break;
        hi = j;
      }
      grid[gy * gw + gx] = med; sig[gy * gw + gx] = s;
    }
  }
  fillNaN(grid, gw, gh);
  medianFilterGrid(grid, gw, gh);
  const sigma = select(Float64Array.from(sig), sig.length >> 1);
  return { gw, gh, w, h, grid, sigma };
}

function fillNaN(g, gw, gh) {
  for (let pass = 0; pass < gw + gh; pass++) {
    let any = false;
    for (let y = 0; y < gh; y++) for (let x = 0; x < gw; x++) {
      const i = y * gw + x;
      if (g[i] === g[i]) continue;
      let s = 0, c = 0;
      for (const [dx, dy] of [[1, 0], [-1, 0], [0, 1], [0, -1]]) {
        const xx = x + dx, yy = y + dy;
        if (xx < 0 || yy < 0 || xx >= gw || yy >= gh) continue;
        const v = g[yy * gw + xx]; if (v === v) { s += v; c++; }
      }
      if (c) g[i] = s / c; else any = true;
    }
    if (!any) break;
  }
  for (let i = 0; i < g.length; i++) if (g[i] !== g[i]) g[i] = 0;
}

function medianFilterGrid(g, gw, gh) {
  const src = Float32Array.from(g), b = new Float64Array(9);
  for (let y = 0; y < gh; y++) for (let x = 0; x < gw; x++) {
    let n = 0;
    for (let dy = -1; dy <= 1; dy++) for (let dx = -1; dx <= 1; dx++) {
      const xx = x + dx, yy = y + dy;
      if (xx < 0 || yy < 0 || xx >= gw || yy >= gh) continue;
      b[n++] = src[yy * gw + xx];
    }
    g[y * gw + x] = select(b, n >> 1, 0, n - 1);
  }
}

// 在网格上双线性取值（坐标为网格所描述图像的像素坐标）
export function sampleGrid(G, x, y) {
  const { gw, gh, w, h, grid } = G;
  let fx = (x + 0.5) * gw / w - 0.5, fy = (y + 0.5) * gh / h - 0.5;
  if (fx < 0) fx = 0; else if (fx > gw - 1) fx = gw - 1;
  if (fy < 0) fy = 0; else if (fy > gh - 1) fy = gh - 1;
  const x0 = Math.min(gw - 2, Math.floor(fx)), y0 = Math.min(gh - 2, Math.floor(fy));
  if (gw < 2 || gh < 2) return grid[0];
  const ax = fx - x0, ay = fy - y0, i = y0 * gw + x0;
  return (grid[i] * (1 - ax) + grid[i + 1] * ax) * (1 - ay) + (grid[i + gw] * (1 - ax) + grid[i + gw + 1] * ax) * ay;
}

// 整幅背景图（双线性插值网格）
export function renderGrid(G, out = null) {
  const { w, h } = G;
  out = out || new Float32Array(w * h);
  for (let y = 0; y < h; y++) for (let x = 0; x < w; x++) out[y * w + x] = sampleGrid(G, x, y);
  return out;
}

// 找星：先减去背景网格，再找 5σ 以上的局部极大，质心 + 二阶矩测 FWHM
export function detectStars(L, w, h, opts = {}) {
  const { maxStars = 600, k = 5, bg = null } = opts;
  const G = bg || backgroundGrid(L, w, h, 32);
  const sigma = Math.max(G.sigma, 1e-6);
  const res = new Float32Array(w * h);
  for (let y = 0; y < h; y++) for (let x = 0; x < w; x++) { const i = y * w + x; res[i] = L[i] - sampleGrid(G, x, y); }
  const thr = k * sigma;
  const cands = [];
  const R = 3, border = 10;
  for (let y = border; y < h - border; y++) {
    const row = y * w;
    for (let x = border; x < w - border; x++) {
      const v = res[row + x];
      if (!(v >= thr)) continue;
      let isMax = true, above = 0;
      for (let dy = -R; dy <= R && isMax; dy++) for (let dx = -R; dx <= R; dx++) {
        const u = res[row + dy * w + x + dx];
        if (u > v || (u === v && (dy < 0 || (dy === 0 && dx < 0)))) { isMax = false; break; }
        if (dx >= -1 && dx <= 1 && dy >= -1 && dy <= 1 && u > 0.5 * thr) above++;
      }
      if (isMax && above >= 5) cands.push(row + x);
    }
  }
  const stars = [];
  for (const idx of cands) {
    const cx0 = idx % w, cy0 = (idx - cx0) / w;
    let sw = 0, sx = 0, sy = 0, peak = res[idx];
    for (let dy = -4; dy <= 4; dy++) for (let dx = -4; dx <= 4; dx++) {
      const v = res[idx + dy * w + dx];
      if (v <= 0) continue;
      sw += v; sx += v * dx; sy += v * dy;
    }
    if (sw <= 0) continue;
    const cx = sx / sw, cy = sy / sw;
    let sxx = 0, syy = 0, sxy = 0;
    for (let dy = -4; dy <= 4; dy++) for (let dx = -4; dx <= 4; dx++) {
      const v = res[idx + dy * w + dx];
      if (v <= 0) continue;
      const ddx = dx - cx, ddy = dy - cy;
      sxx += v * ddx * ddx; syy += v * ddy * ddy; sxy += v * ddx * ddy;
    }
    sxx /= sw; syy /= sw; sxy /= sw;
    const tr = sxx + syy, det = Math.sqrt(Math.max(0, (sxx - syy) ** 2 / 4 + sxy * sxy));
    const l1 = tr / 2 + det, l2 = Math.max(1e-6, tr / 2 - det);
    const fwhm = 2.355 * Math.sqrt(tr / 2);
    const round = Math.sqrt(l2 / l1);
    // 剔除：太尖（热像素团）、太扁（卫星/边缘）
    if (fwhm < 0.6 || round < 0.4) continue;
    // 孔径测光（半径 4，环 6–8 的均值作本地背景）：连续量，不受整数量化影响（Σ正残差在 8 位数据上会有偏）
    let flux = sw;
    if (cx0 >= 9 && cy0 >= 9 && cx0 < w - 9 && cy0 < h - 9) {
      let as = 0, an = 0, bs = 0, bn = 0;
      for (let dy = -8; dy <= 8; dy++) for (let dx = -8; dx <= 8; dx++) {
        const r2 = dx * dx + dy * dy, v = L[idx + dy * w + dx];
        if (r2 <= 16) { as += v; an++; } else if (r2 >= 36 && r2 <= 64 && v === v) { bs += v; bn++; }
      }
      if (bn > 20) flux = as - an * (bs / bn);
    }
    stars.push({ x: cx0 + cx, y: cy0 + cy, flux, peak, fwhm, round });
  }
  stars.sort((a, b) => b.flux - a.flux || a.y - b.y || a.x - b.x);
  return { stars: stars.slice(0, maxStars), total: stars.length, sigma, grid: G };
}
