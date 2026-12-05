// 去拜耳（全分辨率）：自研的"梯度加权色差插值"，确定性。
// 思路来源（公开文献，未参考任何 GPL 实现）：
//  - J. Hamilton, J. Adams, US Patent 5,629,734 (1997, 已过期)：带二阶校正项的方向绿色插值
//  - D. Menon, G. Calvagno, "Color image demosaicking: an overview", Signal Processing: Image Communication 26 (2011)
//  - S.-C. Pei, I.-K. Tam, "Effective color interpolation in CCD color filter arrays using signal correlation", IEEE TCSVT 13(6), 2003
// 与硬判决方向不同，这里用平滑的梯度倒数平方权重混合横/竖（以及四个对角）估计，噪声大的天文数据里不会出现迷宫纹。
//
// 颜色编号：0=R 1=G 2=B。fc 为长度 4 的数组，fc[(y&1)*2+(x&1)] 为 (y,x) 处的颜色。

export const DEMOSAIC_MARGIN = 12; // 行带处理时上下各多读的行数，保证与整幅结果逐位一致（偶数，保持拜耳相位）

export function parsePattern(pat, ox = 0, oy = 0) {
  pat = String(pat || "").toUpperCase().trim();
  if (!/^[RGB]{4}$/.test(pat)) return null;
  const code = { R: 0, G: 1, B: 2 };
  const p = [code[pat[0]], code[pat[1]], code[pat[2]], code[pat[3]]];
  const out = new Uint8Array(4);
  for (let y = 0; y < 2; y++) for (let x = 0; x < 2; x++) out[y * 2 + x] = p[((y + oy) & 1) * 2 + ((x + ox) & 1)];
  return out;
}

// 只对边框（宽 B）做 3×3 同色平均
function borderFill(cfa, W, H, fc, rgb, B) {
  for (let y = 0; y < H; y++) {
    const inner = y >= B && y < H - B;
    for (let x = 0; x < W; x++) {
      if (inner && x === B) x = W - B;
      let s0 = 0, s1 = 0, s2 = 0, n0 = 0, n1 = 0, n2 = 0;
      for (let dy = -1; dy <= 1; dy++) {
        const yy = y + dy;
        if (yy < 0 || yy >= H) continue;
        for (let dx = -1; dx <= 1; dx++) {
          const xx = x + dx;
          if (xx < 0 || xx >= W) continue;
          const c = fc[(yy & 1) * 2 + (xx & 1)], v = cfa[yy * W + xx];
          if (c === 0) { s0 += v; n0++; } else if (c === 1) { s1 += v; n1++; } else { s2 += v; n2++; }
        }
      }
      const i = y * W + x, own = fc[(y & 1) * 2 + (x & 1)];
      rgb[0][i] = own === 0 ? cfa[i] : n0 ? s0 / n0 : 0;
      rgb[1][i] = own === 1 ? cfa[i] : n1 ? s1 / n1 : 0;
      rgb[2][i] = own === 2 ? cfa[i] : n2 ? s2 / n2 : 0;
    }
  }
}

// 全分辨率去拜耳。cfa: Float32Array(W*H)。返回 [R,G,B]
export function demosaic(cfa, W, H, fc, out = null, opts = {}) {
  const N = W * H;
  const R = out?.[0] ?? new Float32Array(N), G = out?.[1] ?? new Float32Array(N), B = out?.[2] ?? new Float32Array(N);
  const rgb = [R, G, B];
  if (W < 12 || H < 12) { borderFill(cfa, W, H, fc, rgb, Math.max(W, H)); return rgb; }
  const c = cfa, w1 = W, w2 = 2 * W;
  const fcAt = (y, x) => fc[(y & 1) * 2 + (x & 1)];
  // 从 x0 起第一个（非）绿色像素的列号
  const firstNG = (y, x0) => (fcAt(y, x0) === 1 ? x0 + 1 : x0);
  const firstG = (y, x0) => (fcAt(y, x0) === 1 ? x0 : x0 + 1);
  const E = 1e-3; // 防零
  // 二阶校正系数：泰勒展开给出 1/8（Malvar-He-Cutler 2004 同值）；专利原文的 1/4 会让星点峰值过冲、通量不守恒
  const LAP = opts.lap ?? 0.125;

  // 1) 方向梯度（每个像素横/竖），用于加权
  const gH = new Float32Array(N), gV = new Float32Array(N);
  for (let y = 2; y < H - 2; y++) {
    for (let x = 2; x < W - 2; x++) {
      const i = y * W + x;
      gH[i] = Math.abs(c[i - 1] - c[i + 1]) + Math.abs(2 * c[i] - c[i - 2] - c[i + 2]);
      gV[i] = Math.abs(c[i - w1] - c[i + w1]) + Math.abs(2 * c[i] - c[i - w2] - c[i + w2]);
    }
  }
  // 2) 绿色：在 R/B 位置用 Hamilton-Adams 型横/竖估计，按邻域梯度平方倒数混合
  for (let i = 0; i < N; i++) G[i] = c[i];
  for (let y = 3; y < H - 3; y++) {
    for (let x = firstNG(y, 3); x < W - 3; x += 2) {
      const i = y * W + x;
      const eh = 0.5 * (c[i - 1] + c[i + 1]) + LAP * (2 * c[i] - c[i - 2] - c[i + 2]);
      const ev = 0.5 * (c[i - w1] + c[i + w1]) + LAP * (2 * c[i] - c[i - w2] - c[i + w2]);
      const dh = E + gH[i - 1] + gH[i] + gH[i + 1];
      const dv = E + gV[i - w1] + gV[i] + gV[i + w1];
      const wh = 1 / (dh * dh), wv = 1 / (dv * dv);
      G[i] = (wh * eh + wv * ev) / (wh + wv);
    }
  }
  // 3) 色差 D = C - G（原生位置）
  const D = new Float32Array(N);
  for (let y = 0; y < H; y++) for (let x = 0; x < W; x++) {
    const i = y * W + x;
    D[i] = fcAt(y, x) === 1 ? 0 : c[i] - G[i];
  }
  // 4) 在 B 位置补 R、在 R 位置补 B：四个对角邻居的色差，按对角梯度加权
  const Dx = new Float32Array(N); // 对侧颜色的色差
  for (let y = 4; y < H - 4; y++) {
    for (let x = firstNG(y, 4); x < W - 4; x += 2) {
      const i = y * W + x;
      const a = i - w1 - 1, b = i - w1 + 1, d = i + w1 - 1, e = i + w1 + 1;
      // P 方向（左上-右下）与 Q 方向（右上-左下）的梯度：色差差分 + 绿色二阶差分
      const gp = E + Math.abs(D[a] - D[e]) + Math.abs(2 * G[i] - G[a] - G[e]);
      const gq = E + Math.abs(D[b] - D[d]) + Math.abs(2 * G[i] - G[b] - G[d]);
      const wp = 1 / (gp * gp), wq = 1 / (gq * gq);
      Dx[i] = (wp * 0.5 * (D[a] + D[e]) + wq * 0.5 * (D[b] + D[d])) / (wp + wq);
    }
  }
  // 组装 R/B 平面在 R/B 位置的值
  for (let y = 0; y < H; y++) for (let x = 0; x < W; x++) {
    const i = y * W + x, k = fcAt(y, x);
    if (k === 0) { R[i] = c[i]; B[i] = G[i] + Dx[i]; }
    else if (k === 2) { B[i] = c[i]; R[i] = G[i] + Dx[i]; }
    else continue;
    if (y >= 4 && y < H - 4 && x >= 4 && x < W - 4) {
      // 钳到四个对角原生样本的范围，只钳下限：防止星点边缘下冲成黑点（黑点旁的像素会被误判为热像素）
      const P = k === 0 ? B : R;
      const a1 = c[i - w1 - 1], a2 = c[i - w1 + 1], a3 = c[i + w1 - 1], a4 = c[i + w1 + 1];
      const lo = Math.min(a1, a2, a3, a4), hi = Math.max(a1, a2, a3, a4);
      if (P[i] < lo) P[i] = lo; void hi;
    }
  }
  // 5) 在 G 位置补 R、B：上下/左右邻居的色差，按方向梯度加权
  for (let y = 5; y < H - 5; y++) {
    for (let x = firstG(y, 5); x < W - 5; x += 2) {
      const i = y * W + x;
      const dh = E + gH[i - 1] + gH[i] + gH[i + 1];
      const dv = E + gV[i - w1] + gV[i] + gV[i + w1];
      const wh = 1 / (dh * dh), wv = 1 / (dv * dv);
      const g0 = G[i];
      for (let k = 0; k < 2; k++) {
        const P = k ? B : R;
        const hd = 0.5 * ((P[i - 1] - G[i - 1]) + (P[i + 1] - G[i + 1]));
        const vd = 0.5 * ((P[i - w1] - G[i - w1]) + (P[i + w1] - G[i + w1]));
        let v = g0 + (wh * hd + wv * vd) / (wh + wv);
        // 钳到同色原生邻居（左右或上下那一对）的范围
        const n1 = fcAt(y, x - 1) === (k ? 2 : 0) ? c[i - 1] : c[i - w1];
        const n2 = fcAt(y, x - 1) === (k ? 2 : 0) ? c[i + 1] : c[i + w1];
        const lo = n1 < n2 ? n1 : n2, hi = n1 < n2 ? n2 : n1;
        P[i] = v < lo ? lo : v; void hi;
      }
    }
  }
  borderFill(cfa, W, H, fc, rgb, 5);
  // 6) 噪声自适应：平坦区域（局部梯度与噪声同量级）改用各通道只取自身样本的双线性插值，
  //    结构区域（星点、边缘）保留色差插值。色差插值会把绿色像素的噪声复制进 R/B，使三通道噪声强相关，
  //    亮度合成后背景噪声偏高；双线性在平坦区噪声最低且通道独立。要求输入以噪声 σ 为单位（opts.noiseUnits）。
  if (opts.adaptive) blendFlat(c, W, H, fc, rgb, gH, gV, opts.adaptive);
  return rgb;
}

// 平坦区混合：活动度 a = 3×3 邻域 (gH+gV) 平均（纯噪声时约 6σ）；a<=a0 全用平滑插值，a>=a1 全用色差插值。
// 平坦区的 R/B 用二次 B 样条型可分离核（在本色格点上 [1,2,1]/4，在格点之间 [1,3,3,1]/8），
// 各像素的噪声放大一致（双线性在格点上/格点间差 2 倍，会留下格纹），且通道之间不相关。
const K0 = [0.25, 0.5, 0.25], K1 = [0.125, 0.375, 0.375, 0.125];
function smoothRB(c, W, i, y, x, py, px) {
  // (py,px)：该颜色格点的行/列相位（0/1）。返回在 (y,x) 处的平滑估计
  const ty = (y - py) & 1, tx = (x - px) & 1;
  const ky = ty ? K1 : K0, kx = tx ? K1 : K0;
  const oy = ty ? -3 : -2, ox = tx ? -3 : -2;
  let s = 0;
  for (let a = 0; a < ky.length; a++) {
    const r = i + (oy + 2 * a) * W + ox;
    let rs = 0;
    for (let b = 0; b < kx.length; b++) rs += kx[b] * c[r + 2 * b];
    s += ky[a] * rs;
  }
  return s;
}
function blendFlat(c, W, H, fc, rgb, gH, gV, cfg) {
  // 阈值相对本区域的"纯噪声活动度"（活动度的中位数，平坦天空占多数时≈噪声水平），与数据尺度、通道增益无关
  const smp = [];
  for (let y = 8; y < H - 8; y += 7) for (let x = 8; x < W - 8; x += 13) { const k = y * W + x; smp.push(gH[k] + gV[k]); }
  let base = 6;
  if (smp.length > 50) { smp.sort((p, q) => p - q); base = smp[smp.length >> 1] || 6; }
  const a0 = (cfg.a0 ?? 2) * base, a1 = (cfg.a1 ?? 6) * base, inv = 1 / (a1 - a0);
  const R = rgb[0], G = rgb[1], B = rgb[2];
  // R、B 格点相位
  let ry = 0, rx = 0, by = 0, bx = 0;
  for (let k = 0; k < 4; k++) { if (fc[k] === 0) { ry = k >> 1; rx = k & 1; } if (fc[k] === 2) { by = k >> 1; bx = k & 1; } }
  const act = new Float32Array(W);
  for (let y = 6; y < H - 6; y++) {
    const o = y * W;
    for (let x = 5; x < W - 5; x++) {
      let s = 0;
      for (let dy = -W; dy <= W; dy += W) { const k = o + dy + x; s += gH[k - 1] + gH[k] + gH[k + 1] + gV[k - 1] + gV[k] + gV[k + 1]; }
      act[x] = s / 9;
    }
    for (let x = 6; x < W - 6; x++) {
      const a = act[x];
      if (a >= a1) continue;
      const t = a <= a0 ? 0 : (a - a0) * inv; // 色差插值的权重
      const i = o + x, k = fc[(y & 1) * 2 + (x & 1)];
      // 绿色在梅花格上：本色点用 [中心 1/2，四个对角同色 1/8]，非绿点用四个正交邻居平均（两者噪声放大接近）
      const bG = k === 1 ? (cfg.smoothG === false ? c[i] : 0.5 * c[i] + 0.125 * (c[i - W - 1] + c[i - W + 1] + c[i + W - 1] + c[i + W + 1])) : 0.25 * (c[i - 1] + c[i + 1] + c[i - W] + c[i + W]);
      const bR = smoothRB(c, W, i, y, x, ry, rx), bB = smoothRB(c, W, i, y, x, by, bx);
      R[i] = t * R[i] + (1 - t) * bR;
      G[i] = t * G[i] + (1 - t) * bG;
      B[i] = t * B[i] + (1 - t) * bB;
    }
  }
}
// 超像素：2×2 → 1 个像素（找星、预检用）
export function superpixel(cal, W, H, fc) {
  const w2 = W >> 1, h2 = H >> 1, n = w2 * h2;
  const R = new Float32Array(n), G = new Float32Array(n), B = new Float32Array(n), L = new Float32Array(n);
  const k0 = fc[0], k1 = fc[1], k2 = fc[2], k3 = fc[3];
  for (let y = 0; y < h2; y++) {
    for (let x = 0; x < w2; x++) {
      const i0 = 2 * y * W + 2 * x, o = y * w2 + x;
      const px0 = cal[i0], px1 = cal[i0 + 1], px2 = cal[i0 + W], px3 = cal[i0 + W + 1];
      let r = 0, g = 0, b = 0;
      if (k0 === 0) r += px0; else if (k0 === 2) b += px0; else g += 0.5 * px0;
      if (k1 === 0) r += px1; else if (k1 === 2) b += px1; else g += 0.5 * px1;
      if (k2 === 0) r += px2; else if (k2 === 2) b += px2; else g += 0.5 * px2;
      if (k3 === 0) r += px3; else if (k3 === 2) b += px3; else g += 0.5 * px3;
      R[o] = r; G[o] = g; B[o] = b; L[o] = (r + g + b) / 3;
    }
  }
  return { w: w2, h: h2, ch: [R, G, B], L };
}
