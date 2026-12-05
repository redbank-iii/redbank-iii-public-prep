// 测试侧独立的找星、星点匹配（允许缩放/旋转/镜像）、FWHM 拟合。不依赖内核。
export function medianOf(a) {
  const s = Float64Array.from(a).sort();
  if (!s.length) return NaN;
  const m = s.length >> 1;
  return s.length % 2 ? s[m] : (s[m - 1] + s[m]) / 2;
}
export function pct(a, q) {
  const s = Float64Array.from(a).sort();
  return s.length ? s[Math.min(s.length - 1, Math.max(0, Math.round(q * (s.length - 1))))] : NaN;
}
// 带 3σ 迭代剔除的 中值 / σ(MAD)
export function robustStats(vals, iters = 4) {
  let v = Float64Array.from(vals).filter(Number.isFinite);
  let med = 0, sig = 0;
  for (let it = 0; it < iters; it++) {
    v.sort(); med = v[v.length >> 1];
    const d = v.map((x) => Math.abs(x - med)).sort();
    sig = 1.4826 * d[d.length >> 1];
    const k = v.filter((x) => Math.abs(x - med) <= 3 * sig);
    if (k.length === v.length || k.length < 10) break;
    v = k;
  }
  return { med, sigma: sig, n: v.length };
}

// 亮度：多通道取平均
export function lum(planes) {
  if (planes.length === 1) return planes[0];
  const n = planes[0].length, L = new Float32Array(n);
  for (const p of planes) for (let i = 0; i < n; i++) L[i] += p[i];
  for (let i = 0; i < n; i++) L[i] /= planes.length;
  return L;
}

// 网格背景图（tile 中值，双线性插值取值）
export function bgModel(L, w, h, tile = 64) {
  const gx = Math.ceil(w / tile), gy = Math.ceil(h / tile), med = new Float32Array(gx * gy), sig = new Float32Array(gx * gy);
  for (let ty = 0; ty < gy; ty++) for (let tx = 0; tx < gx; tx++) {
    const v = [];
    // 末尾不足一格的格子向内平移成完整一格，避免样本太少
    const ys = Math.max(0, Math.min(ty * tile, h - tile)), xs = Math.max(0, Math.min(tx * tile, w - tile));
    for (let y = ys; y < Math.min(h, ys + tile); y += 2) for (let x = xs; x < Math.min(w, xs + tile); x += 2) {
      const u = L[y * w + x]; if (Number.isFinite(u)) v.push(u);
    }
    const st = v.length > 20 ? robustStats(v, 3) : { med: NaN, sigma: NaN };
    med[ty * gx + tx] = st.med; sig[ty * gx + tx] = st.sigma;
  }
  const at = (arr, x, y) => {
    const fx = Math.min(gx - 1, Math.max(0, x / tile - 0.5)), fy = Math.min(gy - 1, Math.max(0, y / tile - 0.5));
    const x0 = Math.floor(fx), y0 = Math.floor(fy), x1 = Math.min(gx - 1, x0 + 1), y1 = Math.min(gy - 1, y0 + 1), ax = fx - x0, ay = fy - y0;
    const g = (i, j) => { const q = arr[j * gx + i]; return Number.isFinite(q) ? q : arr.find(Number.isFinite) ?? 0; };
    return (g(x0, y0) * (1 - ax) + g(x1, y0) * ax) * (1 - ay) + (g(x0, y1) * (1 - ax) + g(x1, y1) * ax) * ay;
  };
  return { gx, gy, tile, med, sig, bg: (x, y) => at(med, x, y), noise: (x, y) => at(sig, x, y) };
}

// 找星：局部背景 + kσ 阈值 + 局部极大 + 加权质心。返回按流量降序
export function detect(L, w, h, opts = {}) {
  const k = opts.k ?? 6, R = opts.radius ?? 3, max = opts.max ?? 400, border = opts.border ?? 8;
  const bm = opts.bm ?? bgModel(L, w, h, opts.tile ?? 64);
  const gsig = medianOf(Array.from(bm.sig).filter((s) => s > 0)) || 1e-6;
  const cands = [];
  for (let y = border; y < h - border; y++) {
    const ty = Math.min(bm.gy - 1, Math.floor(y / bm.tile));
    for (let x = border; x < w - border; x++) {
      const v = L[y * w + x];
      const t = bm.med[ty * bm.gx + Math.min(bm.gx - 1, Math.floor(x / bm.tile))];
      if (!(v > t + k * gsig)) continue;
      let ok = true, above = 0;
      for (let dy = -R; dy <= R && ok; dy++) for (let dx = -R; dx <= R; dx++) {
        const u = L[(y + dy) * w + x + dx];
        if (u > v || (u === v && (dy < 0 || (dy === 0 && dx < 0)))) { ok = false; break; }
        if (Math.abs(dx) <= 1 && Math.abs(dy) <= 1 && u > t + 2 * gsig) above++;
      }
      if (ok && above >= 5) cands.push({ x, y, b: t });
    }
  }
  const stars = [];
  const r = opts.cr ?? 4;
  for (const c of cands) {
    let cx = c.x, cy = c.y, sw = 0, peak = 0;
    for (let it = 0; it < 3; it++) {
      let sx = 0, sy = 0; sw = 0; peak = 0;
      const ix = Math.round(cx), iy = Math.round(cy);
      if (ix - r < 0 || iy - r < 0 || ix + r >= w || iy + r >= h) break;
      for (let dy = -r; dy <= r; dy++) for (let dx = -r; dx <= r; dx++) {
        if (dx * dx + dy * dy > r * r + 1) continue;
        const v = L[(iy + dy) * w + ix + dx] - c.b;
        if (v > peak) peak = v;
        if (v <= 0) continue;
        sw += v; sx += v * (ix + dx); sy += v * (iy + dy);
      }
      if (sw <= 0) break;
      cx = sx / sw; cy = sy / sw;
    }
    if (sw > 0) stars.push({ x: cx, y: cy, flux: sw, peak, bg: c.b });
  }
  stars.sort((a, b) => b.flux - a.flux);
  return { stars: stars.slice(0, max), total: stars.length, noise: gsig, bm };
}

// ---- 仿射变换 [a b c; d e f]：u = a x + b y + c, v = d x + e y + f ----
export const applyA = (T, x, y) => [T[0] * x + T[1] * y + T[2], T[3] * x + T[4] * y + T[5]];
export function invertA(T) {
  const [a, b, c, d, e, f] = T, det = a * e - b * d;
  return [e / det, -b / det, (b * f - c * e) / det, -d / det, a / det, (c * d - a * f) / det];
}
export function fitAffine(pairs) {
  // 最小二乘：分别解 u 和 v 对 (x, y, 1)
  const M = [[0, 0, 0], [0, 0, 0], [0, 0, 0]], bu = [0, 0, 0], bv = [0, 0, 0];
  for (const p of pairs) {
    const r = [p.x, p.y, 1];
    for (let i = 0; i < 3; i++) { bu[i] += r[i] * p.u; bv[i] += r[i] * p.v; for (let j = 0; j < 3; j++) M[i][j] += r[i] * r[j]; }
  }
  const s = (b) => solve3(M, b);
  const U = s(bu), V = s(bv);
  return [U[0], U[1], U[2], V[0], V[1], V[2]];
}
function solve3(M, b) {
  const det = (m) => m[0][0] * (m[1][1] * m[2][2] - m[1][2] * m[2][1]) - m[0][1] * (m[1][0] * m[2][2] - m[1][2] * m[2][0]) + m[0][2] * (m[1][0] * m[2][1] - m[1][1] * m[2][0]);
  const D = det(M);
  return [0, 1, 2].map((c) => det(M.map((row, i) => row.map((v, j) => (j === c ? b[i] : v)))) / D);
}
export function fitSimilarity(pairs, mirror = false) {
  // u = s R (x, ±y) + t ；返回仿射数组
  const m = mirror ? -1 : 1;
  let n = pairs.length, mx = 0, my = 0, mu = 0, mv = 0;
  for (const p of pairs) { mx += p.x; my += m * p.y; mu += p.u; mv += p.v; }
  mx /= n; my /= n; mu /= n; mv /= n;
  let n1 = 0, n2 = 0, den = 0;
  for (const p of pairs) { const x = p.x - mx, y = m * p.y - my, u = p.u - mu, v = p.v - mv; n1 += x * u + y * v; n2 += x * v - y * u; den += x * x + y * y; }
  const a = n1 / den, b = n2 / den;
  return [a, -b * m, mu - a * mx + b * my, b, a * m, mv - b * mx - a * my];
}
export function decompose(T) {
  const det = T[0] * T[4] - T[1] * T[3];
  const mirror = det < 0, scale = Math.sqrt(Math.abs(det));
  const rot = (Math.atan2(T[3], T[0]) * 180) / Math.PI;
  return { mirror, scale, rotationDeg: rot, tx: T[2], ty: T[5] };
}

function triangles(s) {
  const out = [];
  for (let i = 0; i < s.length; i++) for (let j = i + 1; j < s.length; j++) for (let k = j + 1; k < s.length; k++) {
    const d = (a, b) => Math.hypot(s[a].x - s[b].x, s[a].y - s[b].y);
    const sides = [[d(j, k), i], [d(i, k), j], [d(i, j), k]].sort((a, b) => a[0] - b[0]);
    if (sides[0][0] < 1e-6) continue;
    const r1 = sides[0][0] / sides[2][0], r2 = sides[1][0] / sides[2][0];
    if (r2 > 0.92) continue; // 近等腰三角形顶点对应不唯一
    out.push({ r1, r2, v: [sides[0][1], sides[1][1], sides[2][1]] });
  }
  return out.sort((a, b) => a.r1 - b.r1);
}

// 把 ref 星表匹配到 cur 星表，返回 { T: ref→cur 仿射, matched, rms, pairs }；失败返回 null
export function matchStars(ref, cur, opts = {}) {
  const N = opts.n ?? 30, eps = opts.eps ?? 0.005;
  const rs = ref.slice(0, N), cs = cur.slice(0, N);
  const tr = triangles(rs), tc = triangles(cs);
  const votes = new Map();
  for (const t of tc) {
    let lo = 0, hi = tr.length;
    while (lo < hi) { const m = (lo + hi) >> 1; if (tr[m].r1 < t.r1 - eps) lo = m + 1; else hi = m; }
    for (let i = lo; i < tr.length && tr[i].r1 <= t.r1 + eps; i++) {
      if (Math.abs(tr[i].r2 - t.r2) > eps) continue;
      for (let k = 0; k < 3; k++) { const key = tr[i].v[k] * 4096 + t.v[k]; votes.set(key, (votes.get(key) || 0) + 1); }
    }
  }
  const cand = [...votes].sort((a, b) => b[1] - a[1]).slice(0, 60).map(([key, c]) => ({ ri: Math.floor(key / 4096), ci: key % 4096, c }));
  if (cand.length < 3) return null;
  // RANSAC：两点定相似变换（含/不含镜像），统计候选对内点
  const pts = cand.map((q) => ({ x: rs[q.ri].x, y: rs[q.ri].y, u: cs[q.ci].x, v: cs[q.ci].y }));
  const tol = opts.tol ?? 3;
  let best = null;
  for (let i = 0; i < pts.length; i++) for (let j = i + 1; j < pts.length; j++) for (const mir of [false, true]) {
    if (Math.hypot(pts[i].x - pts[j].x, pts[i].y - pts[j].y) < 20) continue; // 两点太近，变换不稳
    const T = fitSimilarity([pts[i], pts[j]], mir);
    if (!T.every(Number.isFinite)) continue;
    const sc = Math.sqrt(Math.abs(T[0] * T[4] - T[1] * T[3]));
    if (sc < 0.05 || sc > 20) continue;
    let inl = 0;
    for (const p of pts) { const [u, v] = applyA(T, p.x, p.y); if (Math.hypot(u - p.u, v - p.v) < tol) inl++; }
    if (!best || inl > best.inl) best = { T, inl };
  }
  if (!best || best.inl < 4) return null;
  // 精化：用全部星（更多）做最近邻配对，迭代仿射最小二乘
  let T = best.T, pairs = [];
  const R2 = ref.slice(0, opts.refine ?? 300), C2 = cur.slice(0, (opts.refine ?? 300) * 2);
  const cell = 16, grid = new Map();
  for (const s of C2) { const k = `${Math.floor(s.x / cell)},${Math.floor(s.y / cell)}`; if (!grid.has(k)) grid.set(k, []); grid.get(k).push(s); }
  for (let it = 0; it < 6; it++) {
    const rad = it < 2 ? tol : Math.max(0.6, tol / 2);
    pairs = [];
    for (const s of R2) {
      const [u, v] = applyA(T, s.x, s.y);
      let bd = rad, bs = null;
      const gx = Math.floor(u / cell), gy = Math.floor(v / cell);
      for (let dy = -1; dy <= 1; dy++) for (let dx = -1; dx <= 1; dx++) for (const c of grid.get(`${gx + dx},${gy + dy}`) || []) {
        const d = Math.hypot(c.x - u, c.y - v); if (d < bd) { bd = d; bs = c; }
      }
      if (bs) pairs.push({ x: s.x, y: s.y, u: bs.x, v: bs.y, rs: s, cs: bs, d: bd });
    }
    // 一颗当前星只配一颗参考星（取最近的），防止退化
    const owner = new Map();
    for (const p of pairs) { const o = owner.get(p.cs); if (!o || p.d < o.d) owner.set(p.cs, p); }
    pairs = [...owner.values()];
    if (pairs.length < 4) return null;
    T = opts.similarity ? fitSimilarity(pairs, decompose(T).mirror) : fitAffine(pairs);
  }
  const sc = decompose(T).scale;
  if (!(sc > 0.05 && sc < 20)) return null;
  const res = pairs.map((p) => { const [u, v] = applyA(T, p.x, p.y); return Math.hypot(u - p.u, v - p.v); });
  return { T, matched: pairs.length, rms: Math.sqrt(res.reduce((s, r) => s + r * r, 0) / res.length), pairs };
}

// 星点 FWHM：环形局部背景 + 径向高斯拟合 ln(I) = ln A - r²/(2σ²)（权重 I²）。饱和（平顶）返回 null
export function fwhmAt(L, w, h, x0, y0, rmax = 8) {
  const ix = Math.round(x0), iy = Math.round(y0), ro = rmax + 5;
  if (ix - ro < 0 || iy - ro < 0 || ix + ro >= w || iy + ro >= h) return null;
  const ann = [];
  for (let dy = -ro; dy <= ro; dy++) for (let dx = -ro; dx <= ro; dx++) {
    const r = Math.hypot(dx, dy); if (r >= rmax + 1 && r <= ro) ann.push(L[(iy + dy) * w + ix + dx]);
  }
  const bg = medianOf(ann);
  let peak = -Infinity;
  const px = [];
  for (let dy = -rmax; dy <= rmax; dy++) for (let dx = -rmax; dx <= rmax; dx++) {
    const v = L[(iy + dy) * w + ix + dx] - bg;
    const r2 = (ix + dx - x0) ** 2 + (iy + dy - y0) ** 2;
    if (r2 > rmax * rmax) continue;
    if (v > peak) peak = v;
    px.push([r2, v]);
  }
  if (!(peak > 0)) return null;
  const nearPeak = px.filter(([, v]) => v > 0.97 * peak).length;
  if (nearPeak > 3) return null; // 平顶 → 饱和
  let sw = 0, sx = 0, sy = 0, sxx = 0, sxy = 0;
  for (const [r2, v] of px) {
    if (v < 0.1 * peak || v <= 0) continue;
    const wgt = v * v, ly = Math.log(v);
    sw += wgt; sx += wgt * r2; sy += wgt * ly; sxx += wgt * r2 * r2; sxy += wgt * r2 * ly;
  }
  const slope = (sw * sxy - sx * sy) / (sw * sxx - sx * sx);
  if (!(slope < 0)) return null;
  const sigma = Math.sqrt(-1 / (2 * slope));
  return { fwhm: 2.3548 * sigma, peak, bg };
}

// 孔径测光（背景扣除后流量）
export function apFlux(L, w, h, x0, y0, r) {
  const ix = Math.round(x0), iy = Math.round(y0), ro = Math.ceil(r * 2) + 2;
  if (ix - ro < 0 || iy - ro < 0 || ix + ro >= w || iy + ro >= h) return null;
  const ann = []; let s = 0, n = 0;
  for (let dy = -ro; dy <= ro; dy++) for (let dx = -ro; dx <= ro; dx++) {
    const d = Math.hypot(ix + dx - x0, iy + dy - y0), v = L[(iy + dy) * w + ix + dx];
    if (d <= r) { s += v; n++; } else if (d >= r * 1.5 + 1 && d <= ro) ann.push(v);
  }
  return s - medianOf(ann) * n;
}

// 双线性取样
export function sample(p, w, h, x, y) {
  if (!(x >= 0 && y >= 0 && x <= w - 1 && y <= h - 1)) return NaN;
  const x0 = Math.min(w - 2, Math.floor(x)), y0 = Math.min(h - 2, Math.floor(y)), fx = x - x0, fy = y - y0, i = y0 * w + x0;
  return (p[i] * (1 - fx) + p[i + 1] * fx) * (1 - fy) + (p[i + w] * (1 - fx) + p[i + w + 1] * fx) * fy;
}
