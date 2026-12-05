// 后期：裁边、去背景、色彩校准、降噪、保色拉伸。全部确定性。
import { select, sampleStats } from "./stats.js";
import { detectStars, backgroundGrid, renderGrid } from "./stars.js";

// ---------- 裁边：去掉覆盖不足的行/列 ----------
export function cropBox(cov, W, H, thr = 0.85, tol = 0.002) {
  let x0 = 0, y0 = 0, x1 = W, y1 = H;
  const bad = (i) => !(cov[i] >= thr);
  const rowBad = (y) => { let n = 0; for (let x = x0; x < x1; x++) if (bad(y * W + x)) n++; return n / (x1 - x0); };
  const colBad = (x) => { let n = 0; for (let y = y0; y < y1; y++) if (bad(y * W + x)) n++; return n / (y1 - y0); };
  // 贪心：每次去掉坏像素比例最高的那条边，直到四边都几乎完好
  for (let it = 0; it < W + H; it++) {
    if (x1 - x0 < 32 || y1 - y0 < 32) break;
    const e = [rowBad(y0), rowBad(y1 - 1), colBad(x0), colBad(x1 - 1)];
    let k = 0; for (let j = 1; j < 4; j++) if (e[j] > e[k]) k = j;
    if (e[k] <= tol) break;
    if (k === 0) y0++; else if (k === 1) y1--; else if (k === 2) x0++; else x1--;
  }
  const m = 8;
  return { x0: Math.min(x0 + m, x1), y0: Math.min(y0 + m, y1), x1: Math.max(x1 - m, x0), y1: Math.max(y1 - m, y0) };
}

export function cropPlane(p, W, box) {
  const w = box.x1 - box.x0, h = box.y1 - box.y0, out = new Float32Array(w * h);
  for (let y = 0; y < h; y++) out.set(p.subarray((y + box.y0) * W + box.x0, (y + box.y0) * W + box.x1), y * w);
  return out;
}

// ---------- 去背景 ----------
// 网格采样 + 鲁棒多项式曲面拟合。用亮度判断哪些格子是"天空"（剔除星云/暗星云格子），三通道共用同一组格子，
// 避免各通道各自误判造成色斑。阶数默认 2（不吃掉大片星云）。
function polyTerms(deg) {
  const t = [];
  for (let i = 0; i <= deg; i++) for (let j = 0; j <= deg - i; j++) t.push([i, j]);
  return t;
}
function solveLS(A, b) {
  const n = b.length;
  A = A.map((r) => r.slice()); b = b.slice();
  for (let i = 0; i < n; i++) {
    let p = i;
    for (let r = i + 1; r < n; r++) if (Math.abs(A[r][i]) > Math.abs(A[p][i])) p = r;
    [A[i], A[p]] = [A[p], A[i]]; [b[i], b[p]] = [b[p], b[i]];
    if (Math.abs(A[i][i]) < 1e-14) A[i][i] = 1e-14;
    for (let r = i + 1; r < n; r++) {
      const f = A[r][i] / A[i][i];
      for (let c = i; c < n; c++) A[r][c] -= f * A[i][c];
      b[r] -= f * b[i];
    }
  }
  const x = new Array(n).fill(0);
  for (let i = n - 1; i >= 0; i--) { let s = b[i]; for (let c = i + 1; c < n; c++) s -= A[i][c] * x[c]; x[i] = s / A[i][i]; }
  return x;
}
function fitPoly(pts, deg, key) {
  const T = polyTerms(deg), n = T.length;
  const A = Array.from({ length: n }, () => new Array(n).fill(0)), b = new Array(n).fill(0);
  for (const q of pts) {
    const t = T.map(([i, j]) => q.x ** i * q.y ** j);
    for (let i = 0; i < n; i++) { b[i] += t[i] * q[key]; for (let j = 0; j < n; j++) A[i][j] += t[i] * t[j]; }
  }
  const coef = solveLS(A, b);
  return (x, y) => { let s = 0; for (let k = 0; k < n; k++) s += coef[k] * x ** T[k][0] * y ** T[k][1]; return s; };
}

export function removeBackground(planes, w, h, opts = {}) {
  const deg = opts.degree ?? 2;
  const nc = planes.length;
  const L = nc === 3 ? lum(planes) : planes[0];
  const GX = 24, GY = Math.max(8, Math.round(24 * h / w));
  const tw = w / GX, th = h / GY;
  const pts = [];
  const buf = new Float64Array(Math.ceil(tw + 1) * Math.ceil(th + 1));
  const tileVal = (p, x0, x1, y0, y1) => {
    let n = 0;
    for (let y = y0; y < y1; y += 2) for (let x = x0; x < x1; x += 2) { const v = p[y * w + x]; if (v === v) buf[n++] = v; }
    if (n < 16) return NaN;
    // 迭代裁剪上侧后取中位数
    let hi = n, med = 0;
    for (let it = 0; it < 4; it++) {
      med = select(buf, hi >> 1, 0, hi - 1);
      const dev = new Float64Array(hi);
      for (let k = 0; k < hi; k++) dev[k] = Math.abs(buf[k] - med);
      const s = 1.4826 * select(dev, hi >> 1);
      let j = 0;
      for (let k = 0; k < hi; k++) if (buf[k] <= med + 2 * s) buf[j++] = buf[k];
      if (j === hi || j < 16) break;
      hi = j;
    }
    return med;
  };
  for (let gy = 0; gy < GY; gy++) for (let gx = 0; gx < GX; gx++) {
    const x0 = Math.floor(gx * tw), x1 = Math.floor((gx + 1) * tw), y0 = Math.floor(gy * th), y1 = Math.floor((gy + 1) * th);
    const q = { x: ((x0 + x1) / 2) / w - 0.5, y: ((y0 + y1) / 2) / h - 0.5, L: tileVal(L, x0, x1, y0, y1), r: [x0, x1, y0, y1] };
    for (let c = 0; c < nc; c++) q["c" + c] = tileVal(planes[c], x0, x1, y0, y1);
    if (q.L === q.L) pts.push(q);
  }
  if (pts.length < 20) return { removed: false };
  // 用亮度挑天空格子：迭代拟合，剔除残差偏高（星云）与明显偏低（暗星云）的格子
  let use = pts;
  for (let it = 0; it < 10; it++) {
    const f = fitPoly(use, deg, "L");
    const res = pts.map((q) => q.L - f(q.x, q.y));
    const ur = use.map((q) => q.L - f(q.x, q.y));
    const s = 1.4826 * select(Float64Array.from(ur.map(Math.abs)), ur.length >> 1) || 1e-9;
    const kept = pts.filter((_, i) => res[i] < 1.0 * s && res[i] > -2.5 * s);
    if (kept.length < Math.max(12, pts.length * 0.2)) break;
    const same = kept.length === use.length && kept.every((q, i) => q === use[i]);
    use = kept;
    if (same) break;
  }
  // 每通道用同一批天空格子拟合并减去
  const models = [];
  for (let c = 0; c < nc; c++) models.push(fitPoly(use, deg, "c" + c));
  const row = new Float64Array(w);
  for (let c = 0; c < nc; c++) {
    const p = planes[c], f = models[c];
    // 曲面在格点上算再插值（多项式很平滑，按 16 像素步长线性插值足够）
    const step = 16;
    for (let y = 0; y < h; y++) {
      const yy = y / h - 0.5;
      for (let x = 0; x < w; x += step) row[x] = f(x / w - 0.5, yy);
      const xl = Math.floor((w - 1) / step) * step;
      const last = f((w - 1) / w - 0.5, yy);
      for (let x = 0; x < w; x++) {
        let v;
        if (x % step === 0) v = row[x];
        else if (x > xl) v = row[xl] + (last - row[xl]) * (x - xl) / (w - 1 - xl);
        else { const a = x - (x % step); v = row[a] + (row[a + step] - row[a]) * (x % step) / step; }
        p[y * w + x] -= v;
      }
    }
  }
  return { removed: true, skyTiles: use.length, totalTiles: pts.length, skyBoxes: use.map((q) => q.r) };
}

export function lum(planes) {
  const [r, g, b] = planes, L = new Float32Array(r.length);
  for (let i = 0; i < L.length; i++) L[i] = (r[i] + g[i] + b[i]) / 3;
  return L;
}

// 天空背景水平与噪声（每通道）：低于亮度中位数的像素做 sigma 裁剪
export function skyStats(planes, w, h) {
  const nc = planes.length;
  const L = nc === 3 ? lum(planes) : planes[0];
  const st = sampleStats(L, 400000);
  const thr = st.med + 1.0 * st.sigma;
  const out = [];
  for (let c = 0; c < nc; c++) {
    const p = planes[c], vals = [];
    const step = Math.max(1, Math.floor(p.length / 400000));
    for (let i = 0; i < p.length; i += step) if (L[i] < thr) vals.push(p[i]);
    const s = sampleStats(Float32Array.from(vals), 400000);
    out.push({ med: s.med, sigma: s.sigma });
  }
  return out;
}

// ---------- 色彩校准 ----------
// 1) 背景中性化：每通道减去天空背景水平
// 2) 星点白平衡：对未饱和的星做孔径测光，令星的中位颜色为白（不依赖星表、离线）
// 天空格子内的各通道背景水平（sigma 裁剪中位数）
export function skyLevels(planes, w, boxes) {
  return planes.map((p) => {
    const v = [];
    for (const [x0, x1, y0, y1] of boxes) for (let y = y0; y < y1; y += 3) for (let x = x0; x < x1; x += 3) v.push(p[y * w + x]);
    return clippedMedian(v);
  });
}
function clippedMedian(vals) {
  let a = Float64Array.from(vals), med = 0;
  for (let it = 0; it < 5; it++) {
    const b = Float64Array.from(a);
    med = select(b, b.length >> 1);
    for (let i = 0; i < b.length; i++) b[i] = Math.abs(a[i] - med);
    const s = 1.4826 * select(b, b.length >> 1);
    const k = a.filter((x) => Math.abs(x - med) < 2.5 * s);
    if (k.length === a.length || k.length < 16) break;
    a = k;
  }
  return med;
}

// 背景参考水平：每个格子里亮度低于格子中位数的像素（避开星点、星云亮处），各通道取中位数，再跨格取中位数
export function bgReference(planes, w, boxes) {
  const L = planes.length === 3 ? lum(planes) : planes[0];
  const per = planes.map(() => []);
  for (const [x0, x1, y0, y1] of boxes) {
    const idx = [], lv = [];
    for (let y = y0; y < y1; y += 2) for (let x = x0; x < x1; x += 2) { const i = y * w + x; idx.push(i); lv.push(L[i]); }
    const lm = select(Float64Array.from(lv), lv.length >> 1);
    planes.forEach((p, c) => {
      const v = [];
      for (let k = 0; k < idx.length; k++) if (lv[k] < lm) v.push(p[idx[k]]);
      if (v.length) per[c].push(select(Float64Array.from(v), v.length >> 1));
    });
  }
  return per.map((a) => (a.length ? select(Float64Array.from(a), a.length >> 1) : 0));
}

export function colorCalibrate(planes, w, h, opts = {}) {
  const sky = opts.skyBoxes ? bgReference(planes, w, opts.skyBoxes).map((med) => ({ med })) : skyStats(planes, w, h);
  for (let c = 0; c < 3; c++) { const p = planes[c], m = sky[c].med; for (let i = 0; i < p.length; i++) p[i] -= m; }
  const L = lum(planes);
  const det = detectStars(L, w, h, { maxStars: 1500, k: 8 });
  let maxv = 0;
  for (let i = 0; i < L.length; i += 7) if (L[i] > maxv) maxv = L[i];
  const rr = [], bb = [];
  for (const s of det.stars) {
    const r = Math.max(3, Math.min(10, 1.6 * s.fwhm));
    const xi = Math.round(s.x), yi = Math.round(s.y), R0 = Math.ceil(r * 2);
    if (xi < R0 || yi < R0 || xi >= w - R0 || yi >= h - R0) continue;
    if (s.peak > 0.5 * maxv) continue; // 可能饱和
    const sum = [0, 0, 0], ann = [[], [], []];
    let n = 0;
    for (let dy = -R0; dy <= R0; dy++) for (let dx = -R0; dx <= R0; dx++) {
      const d2 = dx * dx + dy * dy, i = (yi + dy) * w + xi + dx;
      if (d2 <= r * r) { for (let c = 0; c < 3; c++) sum[c] += planes[c][i]; n++; }
      else if (d2 >= (r + 2) ** 2 && d2 <= R0 * R0) for (let c = 0; c < 3; c++) ann[c].push(planes[c][i]);
    }
    if (ann[0].length < 10) continue;
    const f = [0, 0, 0];
    for (let c = 0; c < 3; c++) {
      const a = Float64Array.from(ann[c]);
      f[c] = sum[c] - n * select(a, a.length >> 1);
    }
    if (f[0] <= 0 || f[1] <= 0 || f[2] <= 0) continue;
    rr.push(f[0] / f[1]); bb.push(f[2] / f[1]);
  }
  let kR = 1, kB = 1, source = "stack";
  if (opts.starColor) {
    // 优先用分析阶段在参考帧原始数据上测得的星点颜色（几百颗亮星、未插值，最可靠）
    kR = 1 / opts.starColor[0]; kB = 1 / opts.starColor[2]; source = "reference frame";
  } else if (rr.length >= 10) {
    kR = 1 / select(Float64Array.from(rr), rr.length >> 1);
    kB = 1 / select(Float64Array.from(bb), bb.length >> 1);
  }
  // 限制极端值
  const rawK = [kR, kB];
  kR = Math.min(8, Math.max(0.125, kR)); kB = Math.min(8, Math.max(0.125, kB));
  const k = [kR, 1, kB];
  for (let c = 0; c < 3; c++) if (k[c] !== 1) { const p = planes[c]; for (let i = 0; i < p.length; i++) p[i] *= k[c]; }
  return { k, rawK, nStars: rr.length, sky, source };
}

// 双窄带（Ha+OIII）合成 HOO：R=Ha，G=B=OIII（OIII 取 G、B 的逆方差加权）。消除绿色偏色，保留青色 OIII。
// boost："auto" 时按信号分布把 OIII 提到与 Ha 相当的可见度（类似 LinearFit，取部分强度，上限 4 倍）
// haInGreen：把一部分 Ha 混进绿通道（G=(OIII+α·Ha)/(1+α)），让 Ha 呈橙红而非品红色；星点（Ha=OIII）颜色不变
export function synthHOO(planes, sigmas, boost = "auto", haInGreen = 0.3) {
  const [r, g, b] = planes;
  const wg = 1 / Math.max(1e-12, sigmas[1] ** 2), wb = 1 / Math.max(1e-12, sigmas[2] ** 2);
  const a = wg / (wg + wb), c = 1 - a;
  for (let i = 0; i < g.length; i++) g[i] = a * g[i] + c * b[i];
  let k = +boost || 1;
  if (boost === "auto") {
    // 用噪声归一化的信号强度比较：90% 分位（视场里多数是星云/背景）减中位数
    const sr = sampleStats(r, 300000), so = sampleStats(g, 300000);
    const hr = sr.pct(0.9) - sr.med, ho = so.pct(0.9) - so.med;
    k = ho > 0 ? Math.pow(Math.max(1, hr / ho), 0.25) : 1;
    k = Math.min(4, k);
  }
  const al = haInGreen, n1 = 1 / (1 + al);
  for (let i = 0; i < g.length; i++) { const o = g[i] * k; g[i] = (o + al * r[i]) * n1; b[i] = o; }
  return { wG: a, wB: c, boost: k, haInGreen: al };
}

// 去绿（SCNR 平均中性法），amount 0..1
export function scnr(planes, amount = 1) {
  const [r, g, b] = planes;
  for (let i = 0; i < g.length; i++) {
    const m = 0.5 * (r[i] + b[i]);
    if (g[i] > m) g[i] = g[i] * (1 - amount) + m * amount;
  }
}

// ---------- 降噪：B3 样条 à trous 小波 + 邻域（块）收缩 ----------
// 参考：J.-L. Starck, F. Murtagh, J. Fadili, "Sparse Image and Signal Processing" (2010)，starlet 变换；
//       T. Cai, B. Silverman, "Incorporating information on neighbouring coefficients into wavelet estimation" (2001)。
const STARLET_NOISE = [0.8908, 0.2007, 0.0856, 0.0413, 0.0205, 0.0103, 0.0052, 0.0026];

function smoothB3(src, dst, w, h, step, tmp) {
  const k0 = 0.375, k1 = 0.25, k2 = 0.0625;
  const mir = (i, n) => (i < 0 ? -i : i >= n ? 2 * n - 2 - i : i);
  for (let y = 0; y < h; y++) {
    const o = y * w;
    for (let x = 0; x < w; x++) {
      let a1 = x - step, b1 = x + step, a2 = x - 2 * step, b2 = x + 2 * step;
      if (a2 < 0 || b2 >= w) { a1 = mir(a1, w); b1 = mir(b1, w); a2 = mir(a2, w); b2 = mir(b2, w); }
      tmp[o + x] = k0 * src[o + x] + k1 * (src[o + a1] + src[o + b1]) + k2 * (src[o + a2] + src[o + b2]);
    }
  }
  for (let y = 0; y < h; y++) {
    let a1 = y - step, b1 = y + step, a2 = y - 2 * step, b2 = y + 2 * step;
    a1 = mir(a1, h); b1 = mir(b1, h); a2 = mir(a2, h); b2 = mir(b2, h);
    const o = y * w, oa1 = a1 * w, ob1 = b1 * w, oa2 = a2 * w, ob2 = b2 * w;
    for (let x = 0; x < w; x++) dst[o + x] = k0 * tmp[o + x] + k1 * (tmp[oa1 + x] + tmp[ob1 + x]) + k2 * (tmp[oa2 + x] + tmp[ob2 + x]);
  }
}

// 3×3 盒均值（平方能量），分离实现
function boxMean3(src, dst, w, h, tmp, step = 1) {
  for (let y = 0; y < h; y++) {
    const o = y * w;
    for (let x = 0; x < w; x++) {
      const a = x - step < 0 ? x : x - step, b = x + step >= w ? x : x + step;
      tmp[o + x] = src[o + a] + src[o + x] + src[o + b];
    }
  }
  for (let y = 0; y < h; y++) {
    const a = (y - step < 0 ? y : y - step) * w, b = (y + step >= h ? y : y + step) * w, o = y * w;
    for (let x = 0; x < w; x++) dst[o + x] = (tmp[a + x] + tmp[o + x] + tmp[b + x]) / 9;
  }
}

// p：平面（原地修改）。sigma：该平面的高斯噪声标准差（线性域）。
// strength：每层的阈值倍数数组；noiseMap（可选）：每像素噪声倍率（信号相关噪声）
export function waveletDenoise(p, w, h, sigma, strength, noiseMap = null) {
  const J = strength.length, n = w * h;
  let cur = Float32Array.from(p);
  const next = new Float32Array(n), tmp = new Float32Array(n), det = new Float32Array(n), en = new Float32Array(n);
  const out = new Float32Array(n);
  for (let j = 0; j < J; j++) {
    smoothB3(cur, next, w, h, 1 << j, tmp);
    for (let i = 0; i < n; i++) det[i] = cur[i] - next[i];
    const lam = strength[j];
    if (lam > 0) {
      const sj = sigma * STARLET_NOISE[j];
      for (let i = 0; i < n; i++) en[i] = det[i] * det[i];
      boxMean3(en, en, w, h, tmp, 1 << Math.max(0, j - 1));
      const t2 = (lam * sj) ** 2;
      if (noiseMap) {
        for (let i = 0; i < n; i++) {
          const t = t2 * noiseMap[i] * noiseMap[i], e = en[i];
          const g = e > t ? 1 - t / e : 0;
          out[i] += det[i] * g;
        }
      } else {
        for (let i = 0; i < n; i++) {
          const e = en[i];
          const g = e > t2 ? 1 - t2 / e : 0;
          out[i] += det[i] * g;
        }
      }
    } else for (let i = 0; i < n; i++) out[i] += det[i];
    cur.set(next);
  }
  for (let i = 0; i < n; i++) p[i] = out[i] + cur[i];
  return p;
}

// 亮度/色度分离降噪：亮度适度，色度强（人眼对色度噪声不敏感，但对色斑很敏感）
export function denoiseRGB(planes, w, h, sigmas, opts = {}) {
  const amt = opts.amount ?? 1;
  const [R, G, B] = planes, n = R.length;
  const L = new Float32Array(n), C1 = new Float32Array(n), C2 = new Float32Array(n);
  for (let i = 0; i < n; i++) { const l = (R[i] + G[i] + B[i]) / 3; L[i] = l; C1[i] = R[i] - G[i]; C2[i] = B[i] - G[i]; }
  const sL = Math.sqrt(sigmas[0] ** 2 + sigmas[1] ** 2 + sigmas[2] ** 2) / 3;
  const s1 = Math.sqrt(sigmas[0] ** 2 + sigmas[1] ** 2), s2 = Math.sqrt(sigmas[2] ** 2 + sigmas[1] ** 2);
  const ls = [3.0, 2.2, 1.6, 1.0, 0.6].map((v) => v * amt);
  const cs = [4.0, 3.5, 3.0, 2.5, 2.0, 1.5].map((v) => v * amt);
  waveletDenoise(L, w, h, sL, ls);
  waveletDenoise(C1, w, h, s1, cs);
  waveletDenoise(C2, w, h, s2, cs);
  for (let i = 0; i < n; i++) {
    const g = L[i] - (C1[i] + C2[i]) / 3;
    R[i] = C1[i] + g; G[i] = g; B[i] = C2[i] + g;
  }
}

// ---------- 拉伸：保色 arcsinh，自动参数 ----------
// 亮度 L 先映射 t=(L-bp)/(wp-bp)，再 y=asinh(βt)/asinh(β)，各通道乘同一比例 y/L（色相不变）
export function stretchRGB(planes, w, h, opts = {}) {
  const nc = planes.length;
  const L = nc === 3 ? lum(planes) : planes[0];
  const st = sampleStats(L, 500000);
  const sigma = Math.max(opts.noise ?? st.sigma, 1e-9);
  const bg = opts.sky ?? st.med;
  let bp = bg - (opts.blackSigma ?? 2.5) * sigma;
  // 白点：亮度 99.95% 分位与背景之上的大跨度取较小者，保证星核不过分膨胀
  const wp = Math.max(st.pct(0.9995), bg + 50 * sigma);
  const target = opts.targetBg ?? 0.12;
  const targetMed = opts.targetMedian ?? 0.22;
  // 二分求 β 使 y(t)=target
  const solveBeta = (t, tgt) => {
    if (!(t > 0) || t >= tgt) return 1e-3;
    let lo = 1e-3, hi = 1e7;
    for (let it = 0; it < 100; it++) {
      const m = Math.sqrt(lo * hi);
      if (Math.asinh(m * t) / Math.asinh(m) < tgt) lo = m; else hi = m;
    }
    return Math.sqrt(lo * hi);
  };
  // 两个约束取较温和者：天空 → target；整幅中位数（星云多的视场里是星云）→ targetMed
  const bSky = solveBeta((bg - bp) / (wp - bp), target);
  const bMed = solveBeta((Math.max(st.med, bg) - bp) / (wp - bp), targetMed);
  let beta = Math.min(bSky, bMed);
  if (bMed < bSky && st.med > bg) {
    // 星云铺满的视场：同时满足 天空→target、中位数→targetMed，解 (黑点, β)；黑点不高于 天空−1σ（不截噪声）
    const inv = (b, y) => Math.sinh(y * Math.asinh(b)) / b;
    let best = null;
    for (let k = 0; k <= 400; k++) {
      const b = Math.exp(Math.log(1e-2) + (Math.log(1e6) - Math.log(1e-2)) * k / 400);
      const ts = inv(b, target), tm = inv(b, targetMed);
      const p = (bg - ts * wp) / (1 - ts);
      if (p > bg - sigma) continue;
      const g = Math.abs((st.med - p) / (wp - p) - tm);
      if (!best || g < best.g) best = { g, b, p };
    }
    if (best) { beta = best.b; bp = best.p; }
  }
  const ab = Math.asinh(beta);
  const sat = opts.saturation ?? 1.0;
  const mix = opts.linkMix ?? 0.5; // 0 = 完全保持色比（色彩最浓），1 = 各通道同一曲线（更自然，弱通道也能显出来）
  const out = new Uint8ClampedArray(w * h * 4);
  const span = wp - bp, f = (t) => (t <= 0 ? 0 : Math.asinh(beta * t) / ab);
  for (let i = 0; i < w * h; i++) {
    const l = L[i];
    let t = (l - bp) / span;
    if (t < 0) t = 0;
    const y = f(t);
    const o = i * 4;
    if (nc === 3) {
      const k = t > 1e-9 ? y / t : beta / ab;
      const tr = (planes[0][i] - bp) / span, tg = (planes[1][i] - bp) / span, tb = (planes[2][i] - bp) / span;
      let r = (1 - mix) * tr * k + mix * f(tr);
      let g = (1 - mix) * tg * k + mix * f(tg);
      let b = (1 - mix) * tb * k + mix * f(tb);
      if (sat !== 1) { const Y = (r + g + b) / 3; r = Y + (r - Y) * sat; g = Y + (g - Y) * sat; b = Y + (b - Y) * sat; }
      if (r < 0) r = 0; if (g < 0) g = 0; if (b < 0) b = 0;
      const mx = r > g ? (r > b ? r : b) : (g > b ? g : b);
      if (mx > 1) {
        // 超出时向白色过渡而不是截断（避免星核偏色）
        const Y = Math.min(1, (r + g + b) / 3);
        const q = (1 - Y) / Math.max(1e-9, mx - Y);
        r = Y + (r - Y) * q; g = Y + (g - Y) * q; b = Y + (b - Y) * q;
      }
      out[o] = r * 255 + 0.5; out[o + 1] = g * 255 + 0.5; out[o + 2] = b * 255 + 0.5;
    } else {
      const v = Math.min(1, y) * 255 + 0.5;
      out[o] = out[o + 1] = out[o + 2] = v;
    }
    out[o + 3] = 255;
  }
  return { rgba: out, params: { bp, wp, beta, target, sigma, bg, bSky, bMed } };
}

// 快速自动拉伸（预览、处理前对比用）：各通道独立 MTF，背景到 0.2
const mtf = (m, x) => (x <= 0 ? 0 : x >= 1 ? 1 : ((m - 1) * x) / ((2 * m - 1) * x - m));
export function quickStretch(planes, w, h, linked = true) {
  const nc = planes.length;
  const stats = planes.map((p) => sampleStats(p, 200000));
  const out = new Uint8ClampedArray(w * h * 4);
  const params = stats.map((s) => {
    const lo = s.med - 2.8 * s.sigma, hi = Math.max(s.pct(0.9999), s.med + 10 * s.sigma);
    return { lo, span: hi - lo, m: mtf(0.2, Math.min(0.999, Math.max(1e-6, (s.med - lo) / (hi - lo)))) };
  });
  if (linked && nc === 3) {
    const avgM = (params[0].m + params[1].m + params[2].m) / 3;
    for (const p of params) p.m = avgM;
  }
  for (let i = 0; i < w * h; i++) {
    const o = i * 4;
    for (let c = 0; c < 3; c++) {
      const pc = params[nc === 3 ? c : 0], v = planes[nc === 3 ? c : 0][i];
      out[o + c] = mtf(pc.m, (v - pc.lo) / pc.span) * 255 + 0.5;
    }
    out[o + 3] = 255;
  }
  return out;
}

// 缩略图（盒子平均下采样 rgba）
export function thumbnail(rgba, w, h, maxW = 640) {
  const f = Math.max(1, Math.ceil(w / maxW));
  const tw = Math.floor(w / f), th = Math.floor(h / f);
  const out = new Uint8ClampedArray(tw * th * 4);
  for (let y = 0; y < th; y++) for (let x = 0; x < tw; x++) {
    let r = 0, g = 0, b = 0;
    for (let dy = 0; dy < f; dy++) for (let dx = 0; dx < f; dx++) {
      const i = ((y * f + dy) * w + x * f + dx) * 4;
      r += rgba[i]; g += rgba[i + 1]; b += rgba[i + 2];
    }
    const o = (y * tw + x) * 4, n = f * f;
    out[o] = r / n; out[o + 1] = g / n; out[o + 2] = b / n; out[o + 3] = 255;
  }
  return { w: tw, h: th, rgba: out };
}

export { backgroundGrid, renderGrid };
