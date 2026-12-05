// 客观画质指标。所有区域都在参考坐标系 R 中定义，再用星点匹配得到的变换 T(R→X) 映射到被测图 X 的原生像素上测量，
// 避免把被测图重采样（重采样会平滑噪声、改变星点）。
import { robustStats, medianOf, pct, applyA, invertA, fwhmAt, apFlux, bgModel } from "./stars.mjs";

// R 中的矩形 → X 中的包围盒（整数，裁剪到图内）
export function mapBox(T, box, w, h) {
  const pts = [[box.x0, box.y0], [box.x1, box.y0], [box.x0, box.y1], [box.x1, box.y1]].map(([x, y]) => applyA(T, x, y));
  const xs = pts.map((p) => p[0]), ys = pts.map((p) => p[1]);
  return {
    x0: Math.max(0, Math.ceil(Math.min(...xs))), x1: Math.min(w - 1, Math.floor(Math.max(...xs))),
    y0: Math.max(0, Math.ceil(Math.min(...ys))), y1: Math.min(h - 1, Math.floor(Math.max(...ys))),
  };
}

export function boxValues(p, w, box, maxN = 40000) {
  const n = (box.x1 - box.x0 + 1) * (box.y1 - box.y0 + 1);
  const step = Math.max(1, Math.floor(Math.sqrt(n / maxN)));
  const v = [];
  for (let y = box.y0; y <= box.y1; y += step) for (let x = box.x0; x <= box.x1; x += step) v.push(p[y * w + x]);
  return v;
}

// 有效区：一行/一列中 ≥99% 像素有效的最大范围（无效 = 非有限值，或所有通道都恰为 0：叠加覆盖不到的黑边）
export function validRect(planes, w, h) {
  const valid = (i) => { let any = false; for (const p of planes) { const v = p[i]; if (!Number.isFinite(v)) return false; if (v !== 0) any = true; } return any; };
  const rowOk = (y) => { let c = 0; for (let x = 0; x < w; x += 2) c += valid(y * w + x); return c >= 0.99 * Math.ceil(w / 2); };
  const colOk = (x) => { let c = 0; for (let y = 0; y < h; y += 2) c += valid(y * w + x); return c >= 0.99 * Math.ceil(h / 2); };
  let y0 = 0, y1 = h - 1, x0 = 0, x1 = w - 1;
  while (y0 < h && !rowOk(y0)) y0++; while (y1 > y0 && !rowOk(y1)) y1--;
  while (x0 < w && !colOk(x0)) x0++; while (x1 > x0 && !colOk(x1)) x1--;
  return { x0, y0, x1, y1 };
}

// ---------- 线性图指标 ----------

// FWHM（R 像素）与孔径流量，对一组 R 中的候选星
export function starMeasures(L, w, h, T, cands, scale, apR_R) {
  return cands.map((s) => {
    const [u, v] = applyA(T, s.x, s.y);
    const f = fwhmAt(L, w, h, u, v, Math.max(4, Math.ceil(4 * scale * 2)));
    const fl = apFlux(L, w, h, u, v, apR_R * scale);
    return { fwhmR: f ? f.fwhm / scale : null, flux: fl };
  });
}

// 背景噪声：在 R 中选好的无星背景格子里，对 X 原生像素做 3σ 剔除后的 MAD σ。
// 同时算"块噪声"：把 X 按 block×block 原生像素求和（block 对应 R 中固定面积），再取块和的稳健 σ——
// 不受去拜耳插值/配准插值造成的像素间相关性影响，是跨分辨率公平比较的主指标。
export function bgNoise(L, w, h, T, tiles, block = 1) {
  const sig = [], med = [], bsig = [], perTile = [];
  for (const t of tiles) {
    const b = mapBox(T, t, w, h);
    if (b.x1 - b.x0 < 8 || b.y1 - b.y0 < 8) { perTile.push(null); continue; }
    const st = robustStats(boxValues(L, w, b));
    sig.push(st.sigma); med.push(st.med);
    if (block >= 1) {
      const sums = [];
      for (let y = b.y0; y + block - 1 <= b.y1; y += block) for (let x = b.x0; x + block - 1 <= b.x1; x += block) {
        let s = 0; for (let dy = 0; dy < block; dy++) for (let dx = 0; dx < block; dx++) s += L[(y + dy) * w + x + dx];
        sums.push(s);
      }
      const bs = sums.length >= 20 ? robustStats(sums).sigma : null;
      if (bs != null) bsig.push(bs);
      perTile.push(bs);
    } else perTile.push(null);
  }
  return { sigma: medianOf(sig), sky: medianOf(med), blockSigma: medianOf(bsig), block, tiles: sig.length, perTile };
}

// 热像素残留：孤立尖峰（峰值 > 背景 + 10σ，8 邻域均值 < 峰值的 25%），每百万像素个数
export function hotPixels(planes, w, h, rect) {
  let count = 0, area = 0;
  for (const p of planes) {
    const bm = bgModel(p, w, h, 128);
    for (let y = Math.max(2, rect.y0); y < Math.min(h - 2, rect.y1); y++) for (let x = Math.max(2, rect.x0); x < Math.min(w - 2, rect.x1); x++) {
      const i = y * w + x, v = p[i];
      const ty = Math.min(bm.gy - 1, Math.floor(y / 128)), tx = Math.min(bm.gx - 1, Math.floor(x / 128));
      const b = bm.med[ty * bm.gx + tx], s = bm.sig[ty * bm.gx + tx];
      if (!(v - b > 10 * s)) continue;
      let nb = 0, mx = true;
      for (let dy = -1; dy <= 1; dy++) for (let dx = -1; dx <= 1; dx++) { if (!dx && !dy) continue; const u = p[i + dy * w + dx]; nb += u; if (u >= v) mx = false; }
      if (mx && nb / 8 - b < 0.25 * (v - b)) count++;
    }
    area += (rect.x1 - rect.x0) * (rect.y1 - rect.y0);
  }
  return (count / area) * 1e6;
}

// 卫星/飞机轨迹：降采样残差图上做 Hough，找"长且连续"的直线
export function satelliteTrails(L, w, h, rect) {
  const f = Math.max(1, Math.round(Math.max(rect.x1 - rect.x0, rect.y1 - rect.y0) / 1000));
  const W = Math.floor((rect.x1 - rect.x0) / f), H = Math.floor((rect.y1 - rect.y0) / f);
  const D = new Float32Array(W * H);
  for (let y = 0; y < H; y++) for (let x = 0; x < W; x++) {
    let s = 0; for (let dy = 0; dy < f; dy++) for (let dx = 0; dx < f; dx++) s += L[(rect.y0 + y * f + dy) * w + rect.x0 + x * f + dx];
    D[y * W + x] = s / (f * f);
  }
  // 星掩膜：未平滑图上 > 4σ 的连通块，若外接框 ≤ 15px（致密）则视为星，膨胀 2px；长条连通块（亮轨迹）保留
  const bm0 = bgModel(D, W, H, 32);
  const sig0 = medianOf(Array.from(bm0.sig).filter((s) => s > 0)) || 1e-9;
  const hi = new Uint8Array(W * H), star = new Uint8Array(W * H), seen = new Uint8Array(W * H);
  const bgAt = (bm, x, y) => bm.med[Math.min(bm.gy - 1, Math.floor(y / 32)) * bm.gx + Math.min(bm.gx - 1, Math.floor(x / 32))];
  for (let y = 0; y < H; y++) for (let x = 0; x < W; x++) if (D[y * W + x] - bgAt(bm0, x, y) > 4 * sig0) hi[y * W + x] = 1;
  for (let i0 = 0; i0 < W * H; i0++) {
    if (!hi[i0] || seen[i0]) continue;
    const comp = [i0]; seen[i0] = 1; let x0 = W, x1 = 0, y0 = H, y1 = 0;
    for (let q = 0; q < comp.length; q++) {
      const i = comp[q], x = i % W, y = (i / W) | 0;
      x0 = Math.min(x0, x); x1 = Math.max(x1, x); y0 = Math.min(y0, y); y1 = Math.max(y1, y);
      for (let dy = -1; dy <= 1; dy++) for (let dx = -1; dx <= 1; dx++) {
        const X = x + dx, Y = y + dy; if (X < 0 || Y < 0 || X >= W || Y >= H) continue;
        const j = Y * W + X; if (hi[j] && !seen[j]) { seen[j] = 1; comp.push(j); }
      }
    }
    // 二阶矩判断形状：细长碎片（轨迹被噪声打断的片段）不算星
    let mx = 0, my = 0; for (const i of comp) { mx += i % W; my += (i / W) | 0; } mx /= comp.length; my /= comp.length;
    let sxx = 0, syy = 0, sxy = 0; for (const i of comp) { const dx = (i % W) - mx, dy = ((i / W) | 0) - my; sxx += dx * dx; syy += dy * dy; sxy += dx * dy; }
    const tr = (sxx + syy) / comp.length, det = (sxx * syy - sxy * sxy) / comp.length ** 2, disc = Math.sqrt(Math.max(0, tr * tr / 4 - det));
    const elong = (tr / 2 + disc) / Math.max(1e-6, tr / 2 - disc);
    if (x1 - x0 <= 15 && y1 - y0 <= 15 && (comp.length < 4 || elong < 4)) for (const i of comp) {
      const x = i % W, y = (i / W) | 0;
      for (let dy = -3; dy <= 3; dy++) for (let dx = -3; dx <= 3; dx++) { const X = x + dx, Y = y + dy; if (X >= 0 && Y >= 0 && X < W && Y < H) star[Y * W + X] = 1; }
    }
  }
  // 3×3 盒式平滑：对 1–3 像素宽的细线相当于匹配滤波，提高沿线信噪比
  const Sm = new Float32Array(W * H);
  for (let y = 1; y < H - 1; y++) for (let x = 1; x < W - 1; x++) {
    let s = 0; for (let dy = -1; dy <= 1; dy++) for (let dx = -1; dx <= 1; dx++) s += D[(y + dy) * W + x + dx];
    Sm[y * W + x] = s / 9;
  }
  const bm = bgModel(Sm, W, H, 32);
  const sig = medianOf(Array.from(bm.sig).filter((s) => s > 0)) || 1e-9;
  const on = new Uint8Array(W * H);
  for (let y = 4; y < H - 4; y++) for (let x = 4; x < W - 4; x++) if (!star[y * W + x] && Sm[y * W + x] - bgAt(bm, x, y) > 2.5 * sig) on[y * W + x] = 1;
  const NT = 360, diag = Math.ceil(Math.hypot(W, H)), acc = new Uint32Array(NT * (2 * diag + 1));
  const cs = Array.from({ length: NT }, (_, t) => [Math.cos((t * Math.PI) / NT), Math.sin((t * Math.PI) / NT)]);
  for (let y = 0; y < H; y++) for (let x = 0; x < W; x++) {
    if (!on[y * W + x]) continue;
    for (let t = 0; t < NT; t++) acc[t * (2 * diag + 1) + Math.round(x * cs[t][0] + y * cs[t][1]) + diag]++;
  }
  const peaks = [];
  for (let t = 0; t < NT; t++) for (let r = 0; r < 2 * diag + 1; r++) { const v = acc[t * (2 * diag + 1) + r]; if (v >= 150) peaks.push({ t, r: r - diag, v }); }
  peaks.sort((a, b) => b.v - a.v);
  const lines = [];
  for (const p of peaks.slice(0, 200)) {
    if (lines.some((l) => Math.min(Math.abs(l.t - p.t), NT - Math.abs(l.t - p.t)) < 8 && Math.abs(Math.abs(l.r) - Math.abs(p.r)) < 12)) continue;
    // 沿线检查连续性：可见长度内亮点（±1 像素）占比
    const [c, s] = cs[p.t]; let len = 0, hit = 0, run = 0, best = 0;
    for (let k = -diag; k <= diag; k++) {
      const x = Math.round(p.r * c - k * s), y = Math.round(p.r * s + k * c);
      if (x < 1 || y < 1 || x >= W - 1 || y >= H - 1 || star[y * W + x]) continue;
      len++;
      let any = 0; for (let d = -1; d <= 1; d++) any |= on[(y + Math.round(d * c)) * W + x + Math.round(d * s)];
      if (any) { hit++; run++; best = Math.max(best, run); } else run = Math.max(0, run - 2);
    }
    if (len > 200 && hit > 150 && hit / len > 0.4) lines.push({ t: p.t, r: p.r, v: p.v, fill: +(hit / len).toFixed(2), angleDeg: (p.t * 180) / NT });
    if (lines.length >= 20) break;
  }
  return { count: lines.length, lines: lines.slice(0, 5), downsample: f };
}

// ---------- 成片指标（planes 为 0..1 的 R,G,B） ----------

export function lum01(planes) {
  const n = planes[0].length, L = new Float32Array(n);
  for (let i = 0; i < n; i++) L[i] = (planes[0][i] + planes[1][i] + planes[2][i]) / 3;
  return L;
}

// 背景平坦度：网格各格亮度第 25 百分位（≈ 背景中值，压低星和星云）的极差，单位 = 满幅 %
export function flatness(L, w, h, T, cells) {
  const v = cells.map((c) => pct(boxValues(L, w, mapBox(T, c, w, h), 20000), 0.25));
  const all = v.filter(Number.isFinite);
  const bg = v.filter((x, i) => cells[i].isBg && Number.isFinite(x));
  return { rangeAll: 100 * (Math.max(...all) - Math.min(...all)), rangeBg: 100 * (Math.max(...bg) - Math.min(...bg)), cells: v };
}

// 背景色中性：背景格中各通道中值 → 跨格中值；误差 = (max-min)/mean（相对）以及绝对 8 位色阶差
export function bgNeutrality(planes, w, h, T, cells, key = "isBg") {
  const per = [[], [], []];
  for (const c of cells) {
    if (!c[key]) continue;
    const b = mapBox(T, c, w, h);
    const L = boxValues(lum01Box(planes, w, b), b.x1 - b.x0 + 1, { x0: 0, y0: 0, x1: b.x1 - b.x0, y1: b.y1 - b.y0 });
    const thr = pct(L, 0.5); // 只取格内较暗的一半像素，避开星点
    for (let ch = 0; ch < 3; ch++) {
      const vals = [];
      const n = (b.x1 - b.x0 + 1) * (b.y1 - b.y0 + 1), step = Math.max(1, Math.floor(Math.sqrt(n / 20000)));
      for (let y = b.y0; y <= b.y1; y += step) for (let x = b.x0; x <= b.x1; x += step) {
        const i = y * w + x; if ((planes[0][i] + planes[1][i] + planes[2][i]) / 3 <= thr) vals.push(planes[ch][i]);
      }
      per[ch].push(medianOf(vals));
    }
  }
  const m = per.map(medianOf), mean = (m[0] + m[1] + m[2]) / 3;
  return { rgb: m.map((x) => +(x * 255).toFixed(2)), rel: 100 * (Math.max(...m) - Math.min(...m)) / (mean || 1e-9), absLevels: 255 * (Math.max(...m) - Math.min(...m)), level: mean * 255 };
}
function lum01Box(planes, w, b) {
  const bw = b.x1 - b.x0 + 1, bh = b.y1 - b.y0 + 1, out = new Float32Array(bw * bh);
  for (let y = 0; y < bh; y++) for (let x = 0; x < bw; x++) { const i = (b.y0 + y) * w + b.x0 + x; out[y * bw + x] = (planes[0][i] + planes[1][i] + planes[2][i]) / 3; }
  return out;
}

// 星色：候选星的晕部（亮度 0.2–0.92，避开饱和白核），扣除环形背景后的 RGB
export function starColors(planes, w, h, T, cands, rR, scale) {
  const out = [];
  const r = Math.max(2, rR * scale), ro = Math.ceil(r * 2) + 2;
  for (const s of cands) {
    const [u, v] = applyA(T, s.x, s.y), ix = Math.round(u), iy = Math.round(v);
    if (ix - ro < 0 || iy - ro < 0 || ix + ro >= w || iy + ro >= h) continue;
    const sum = [0, 0, 0], ann = [[], [], []]; let n = 0;
    for (let dy = -ro; dy <= ro; dy++) for (let dx = -ro; dx <= ro; dx++) {
      const d = Math.hypot(ix + dx - u, iy + dy - v), i = (iy + dy) * w + ix + dx;
      if (d >= r * 1.5 + 1) { for (let c = 0; c < 3; c++) ann[c].push(planes[c][i]); continue; }
      if (d > r) continue;
      const l = (planes[0][i] + planes[1][i] + planes[2][i]) / 3;
      if (l < 0.2 || l > 0.92) continue;
      for (let c = 0; c < 3; c++) sum[c] += planes[c][i];
      n++;
    }
    if (n < 3) continue;
    const bg = ann.map(medianOf), c = sum.map((x, k) => Math.max(1e-4, x / n - bg[k]));
    const t = c[0] + c[1] + c[2];
    out.push({ r: c[0] / t, g: c[1] / t, b: c[2] / t });
  }
  if (out.length < 10) return { n: out.length };
  const gEx = out.map((q) => q.g / ((q.r + q.b) / 2) - 1);
  const c1 = out.map((q) => q.b - q.r);
  return {
    n: out.length,
    greenExcess: 100 * medianOf(gEx),                       // >0 偏绿，<0 偏品红
    cyanCast: 100 * medianOf(out.map((q) => (q.g + q.b) / 2 / q.r - 1)), // >0 偏青
    spread: 100 * (pct(c1, 0.84) - pct(c1, 0.16)) / 2,     // 蓝-红色指数 1σ 散布（星色丰富度）
  };
}

// 黑边：从四边向内连续"近黑"（亮度 < 2/255 的像素超过一半）的行/列数；以及近黑像素占比
export function blackBorder(L, w, h) {
  const dark = (i) => L[i] < 2 / 255;
  const rowDark = (y) => { let c = 0; for (let x = 0; x < w; x++) c += dark(y * w + x); return c > w / 2; };
  const colDark = (x) => { let c = 0; for (let y = 0; y < h; y++) c += dark(y * w + x); return c > h / 2; };
  let t = 0, b = 0, l = 0, r = 0;
  while (t < h && rowDark(t)) t++; while (b < h && rowDark(h - 1 - b)) b++;
  while (l < w && colDark(l)) l++; while (r < w && colDark(w - 1 - r)) r++;
  let nd = 0; for (let i = 0; i < L.length; i++) nd += dark(i);
  return { top: t, bottom: b, left: l, right: r, max: Math.max(t, b, l, r), darkFrac: (100 * nd) / L.length };
}

// 彩色/亮度线条：逐行/逐列各通道均值，与 ±8 邻居中值比，偏离 > max(3 色阶, 8×MAD) 记为一条线（排除黑边）
export function lineArtifacts(planes, w, h, rect) {
  const res = { rows: 0, cols: 0, examples: [] };
  for (const axis of ["rows", "cols"]) {
    const N = axis === "rows" ? rect.y1 - rect.y0 + 1 : rect.x1 - rect.x0 + 1;
    const prof = planes.map(() => new Float64Array(N));
    for (let k = 0; k < N; k++) for (let c = 0; c < planes.length; c++) {
      const p = planes[c]; let s = 0, n = 0;
      if (axis === "rows") { const y = rect.y0 + k; for (let x = rect.x0; x <= rect.x1; x += 2) { s += p[y * w + x]; n++; } }
      else { const x = rect.x0 + k; for (let y = rect.y0; y <= rect.y1; y += 2) { s += p[y * w + x]; n++; } }
      prof[c][k] = (s / n) * 255;
    }
    const flagged = new Set();
    for (let c = 0; c < planes.length; c++) {
      const d = new Float64Array(N);
      for (let k = 0; k < N; k++) {
        const nb = []; for (let j = -8; j <= 8; j++) if (j && k + j >= 0 && k + j < N) nb.push(prof[c][k + j]);
        d[k] = prof[c][k] - medianOf(nb);
      }
      const mad = 1.4826 * medianOf(Array.from(d, Math.abs));
      const thr = Math.max(3, 8 * mad);
      for (let k = 0; k < N; k++) if (Math.abs(d[k]) > thr) { flagged.add(k); if (res.examples.length < 6) res.examples.push(`${axis === "rows" ? "行" : "列"}${k + (axis === "rows" ? rect.y0 : rect.x0)} 通道${"RGB"[c] ?? c} ${d[k] > 0 ? "+" : ""}${d[k].toFixed(1)}`); }
    }
    res[axis] = flagged.size;
  }
  return res;
}

export { invertA };

// 配对比值的中位数及 bootstrap 95% 置信区间（固定种子，结果可复现）
export function pairedRatioCI(a, b, iters = 2000) {
  const r = [];
  for (let i = 0; i < a.length; i++) if (a[i] > 0 && b[i] > 0) r.push(a[i] / b[i]);
  if (r.length < 5) return null;
  let s = 12345; const rnd = () => ((s = (s * 1103515245 + 12345) & 0x7fffffff) / 0x7fffffff);
  const meds = [];
  for (let k = 0; k < iters; k++) { const x = new Float64Array(r.length); for (let i = 0; i < r.length; i++) x[i] = r[Math.floor(rnd() * r.length)]; meds.push(medianOf(x)); }
  meds.sort((x, y) => x - y);
  return { median: medianOf(r), lo: meds[Math.floor(iters * 0.025)], hi: meds[Math.floor(iters * 0.975)], n: r.length };
}
// 验收判定：比值 ≤ 1 → 通过；置信区间包含 1 → "持平"（差异在测量误差内，按通过计）；否则不通过
export function judgeRatio(ci) {
  if (!ci) return null;
  if (ci.median <= 1) return "pass";
  if (ci.lo <= 1) return "tie";
  return "fail";
}
