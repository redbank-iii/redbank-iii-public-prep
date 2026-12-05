// 对齐：三角形相似匹配求初值，再用全部星点做仿射最小二乘精修
// 变换 T 把参考帧坐标映射到当前帧坐标：u = a*x + b*y + c, v = d*x + e*y + f
import { median } from "./stats.js";

function triangles(stars, n) {
  const s = stars.slice(0, n), out = [];
  for (let i = 0; i < s.length; i++) for (let j = i + 1; j < s.length; j++) for (let k = j + 1; k < s.length; k++) {
    const d = (a, b) => Math.hypot(s[a].x - s[b].x, s[a].y - s[b].y);
    const sides = [[d(j, k), i], [d(i, k), j], [d(i, j), k]].sort((a, b) => a[0] - b[0]);
    if (sides[2][0] < 40) continue;
    out.push({ r1: sides[0][0] / sides[2][0], r2: sides[1][0] / sides[2][0], v: [sides[0][1], sides[1][1], sides[2][1]] });
  }
  return out;
}

function fitSimilarity(pairs) {
  let n = pairs.length, sx = 0, sy = 0, su = 0, sv = 0;
  for (const p of pairs) { sx += p.x; sy += p.y; su += p.u; sv += p.v; }
  const mx = sx / n, my = sy / n, mu = su / n, mv = sv / n;
  let num1 = 0, num2 = 0, den = 0;
  for (const p of pairs) {
    const x = p.x - mx, y = p.y - my, u = p.u - mu, v = p.v - mv;
    num1 += x * u + y * v; num2 += x * v - y * u; den += x * x + y * y;
  }
  const a = num1 / den, b = num2 / den;
  // u = a x - b y + tx ; v = b x + a y + ty
  return { a, b: -b, c: mu - a * mx + b * my, d: b, e: a, f: mv - b * mx - a * my };
}

// 仿射最小二乘（中心化后解 3×3 正规方程两次）
function fitAffine(pairs) {
  const n = pairs.length;
  let mx = 0, my = 0, mu = 0, mv = 0;
  for (const p of pairs) { mx += p.x; my += p.y; mu += p.u; mv += p.v; }
  mx /= n; my /= n; mu /= n; mv /= n;
  let sxx = 0, sxy = 0, syy = 0, sxu = 0, syu = 0, sxv = 0, syv = 0;
  for (const p of pairs) {
    const x = p.x - mx, y = p.y - my, u = p.u - mu, v = p.v - mv;
    sxx += x * x; sxy += x * y; syy += y * y; sxu += x * u; syu += y * u; sxv += x * v; syv += y * v;
  }
  const det = sxx * syy - sxy * sxy;
  if (!(Math.abs(det) > 1e-9)) return null;
  const a = (sxu * syy - syu * sxy) / det, b = (syu * sxx - sxu * sxy) / det;
  const d = (sxv * syy - syv * sxy) / det, e = (syv * sxx - sxv * sxy) / det;
  return { a, b, c: mu - a * mx - b * my, d, e, f: mv - d * mx - e * my };
}

export const applyT = (T, x, y) => [T.a * x + T.b * y + T.c, T.d * x + T.e * y + T.f];
export const IDENTITY = { a: 1, b: 0, c: 0, d: 0, e: 1, f: 0 };

function triangleMatch(ref, cur) {
  const N = 24;
  const tr = triangles(ref, N), tc = triangles(cur, N);
  const votes = new Map();
  tr.sort((a, b) => a.r1 - b.r1);
  const eps = 0.005;
  for (const t of tc) {
    let lo = 0, hi = tr.length;
    while (lo < hi) { const m = (lo + hi) >> 1; if (tr[m].r1 < t.r1 - eps) lo = m + 1; else hi = m; }
    for (let i = lo; i < tr.length && tr[i].r1 <= t.r1 + eps; i++) {
      if (Math.abs(tr[i].r2 - t.r2) > eps) continue;
      for (let k = 0; k < 3; k++) {
        const key = t.v[k] * 1000 + tr[i].v[k];
        votes.set(key, (votes.get(key) || 0) + 1);
      }
    }
  }
  const best = new Map();
  for (const [key, c] of [...votes].sort((a, b) => a[0] - b[0])) {
    const ci = Math.floor(key / 1000), ri = key % 1000;
    if (!best.has(ci) || best.get(ci).c < c) best.set(ci, { ri, c });
  }
  let pairs = [];
  for (const [ci, { ri, c }] of best) if (c >= 3) pairs.push({ x: ref[ri].x, y: ref[ri].y, u: cur[ci].x, v: cur[ci].y });
  if (pairs.length < 4) return null;
  let T = null;
  for (let iter = 0; iter < 6; iter++) {
    T = fitSimilarity(pairs);
    const res = pairs.map((p) => { const [u, v] = applyT(T, p.x, p.y); return Math.hypot(u - p.u, v - p.v); });
    const tol = Math.max(3, median(res) * 3);
    const kept = pairs.filter((_, i) => res[i] < tol);
    if (kept.length === pairs.length || kept.length < 4) break;
    pairs = kept;
  }
  const scale = Math.hypot(T.a, T.d);
  if (pairs.length < 4 || Math.abs(scale - 1) > 0.05) return null;
  return T;
}

// 用变换把参考星投到当前帧，最近邻配对后仿射精修
function refine(ref, cur, T0, radius) {
  // 当前帧星点按网格索引
  const cell = 16, idx = new Map();
  cur.forEach((s, i) => { const k = Math.floor(s.x / cell) + "," + Math.floor(s.y / cell); (idx.get(k) || idx.set(k, []).get(k)).push(i); });
  let T = T0, pairs = [];
  for (let iter = 0; iter < 4; iter++) {
    pairs = [];
    const r2 = radius * radius;
    for (const s of ref) {
      const [u, v] = applyT(T, s.x, s.y);
      const gx = Math.floor(u / cell), gy = Math.floor(v / cell);
      let best = -1, bd = r2;
      for (let dy = -1; dy <= 1; dy++) for (let dx = -1; dx <= 1; dx++) {
        for (const i of idx.get(gx + dx + "," + (gy + dy)) || []) {
          const d = (cur[i].x - u) ** 2 + (cur[i].y - v) ** 2;
          if (d < bd) { bd = d; best = i; }
        }
      }
      if (best >= 0) pairs.push({ x: s.x, y: s.y, u: cur[best].x, v: cur[best].y, fr: s.flux, fc: cur[best].flux, sat: !!(s.sat || cur[best].sat) });
    }
    if (pairs.length < 6) return null;
    const T2 = fitAffine(pairs);
    if (!T2) return null;
    T = T2;
    radius = Math.max(1.5, radius * 0.5);
  }
  // 最后一轮剔除残差大的再拟合
  let res = pairs.map((p) => { const [u, v] = applyT(T, p.x, p.y); return Math.hypot(u - p.u, v - p.v); });
  const tol = Math.max(0.5, 3 * median(res));
  pairs = pairs.filter((_, i) => res[i] < tol);
  if (pairs.length < 6) return null;
  T = fitAffine(pairs);
  res = pairs.map((p) => { const [u, v] = applyT(T, p.x, p.y); return Math.hypot(u - p.u, v - p.v); });
  const rms = Math.sqrt(res.reduce((s, r) => s + r * r, 0) / res.length);
  return { T, matched: pairs.length, rms, pairs };
}

// ref, cur：星表（全分辨率坐标，按亮度降序）。返回 { T, matched, rms, fluxRatio } 或 null
export function matchStars(ref, cur) {
  const T0 = triangleMatch(ref, cur);
  if (!T0) return null;
  const r = refine(ref.slice(0, 400), cur, T0, 6);
  if (!r) return null;
  // 透明度：配对星的流量比（参考/当前）中位数
  // 最亮的 25% 可能饱和或非线性（8 位、短位深数据尤甚），不参与；再排除标记为饱和的
  const okp = r.pairs.filter((p) => p.fc > 0 && p.fr > 0);
  const fsort = okp.map((p) => p.fr).sort((a, b) => a - b), fcap = fsort.length ? fsort[Math.floor(fsort.length * 0.75)] : Infinity;
  let ratios = okp.filter((p) => !p.sat && p.fr <= fcap).map((p) => p.fr / p.fc);
  if (ratios.length < 5) ratios = r.pairs.filter((p) => p.fc > 0 && p.fr > 0).map((p) => p.fr / p.fc);
  const fluxRatio = ratios.length >= 5 ? median(ratios) : 1;
  return { T: r.T, matched: r.matched, rms: r.rms, fluxRatio };
}
