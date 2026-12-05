// 统计工具（确定性，无随机数）

// 原地选择第 k 小（Hoare + 三数取中），a 为可写类数组，范围 [lo, hi]
export function select(a, k, lo = 0, hi = a.length - 1) {
  while (hi > lo) {
    const mid = (lo + hi) >> 1;
    // 三数取中
    let x = a[lo], y = a[mid], z = a[hi];
    let p = x < y ? (y < z ? y : x < z ? z : x) : (x < z ? x : y < z ? z : y);
    let i = lo, j = hi;
    while (i <= j) {
      while (a[i] < p) i++;
      while (a[j] > p) j--;
      if (i <= j) { const t = a[i]; a[i] = a[j]; a[j] = t; i++; j--; }
    }
    if (k <= j) hi = j;
    else if (k >= i) lo = i;
    else return a[k];
  }
  return a[k];
}

export function medianOf(arr, n = arr.length) {
  if (!n) return 0;
  const a = arr.length === n && arr instanceof Float64Array ? Float64Array.from(arr) : Float64Array.from(arr.subarray ? arr.subarray(0, n) : arr.slice(0, n));
  return select(a, n >> 1);
}

export function median(arr) {
  const a = Float64Array.from(arr);
  return a.length ? select(a, a.length >> 1) : 0;
}

// 抽样统计：中位数、MAD、分位数
export function sampleStats(a, maxN = 250000, mask = null) {
  const step = Math.max(1, Math.floor(a.length / maxN));
  const s = [];
  for (let i = 0; i < a.length; i += step) {
    const v = a[i];
    if (Number.isFinite(v) && (!mask || mask[i])) s.push(v);
  }
  const f = Float64Array.from(s).sort();
  const med = f.length ? f[f.length >> 1] : 0;
  const dev = new Float64Array(f.length);
  for (let i = 0; i < f.length; i++) dev[i] = Math.abs(f[i] - med);
  const mad = f.length ? select(dev, dev.length >> 1) : 0;
  const pct = (q) => (f.length ? f[Math.min(f.length - 1, Math.max(0, Math.floor(q * (f.length - 1))))] : 0);
  return { med, mad, sigma: 1.4826 * mad, pct, n: f.length };
}

// 迭代 sigma 裁剪的背景估计（返回 med、sigma）
export function clippedStats(vals, k = 3, iters = 5) {
  let a = Float64Array.from(vals).sort();
  let lo = 0, hi = a.length;
  let med = 0, sigma = 0;
  for (let it = 0; it < iters && hi - lo > 4; it++) {
    const n = hi - lo;
    med = a[lo + (n >> 1)];
    const dev = new Float64Array(n);
    for (let i = 0; i < n; i++) dev[i] = Math.abs(a[lo + i] - med);
    sigma = 1.4826 * select(dev, n >> 1);
    if (!(sigma > 0)) break;
    let nlo = lo, nhi = hi;
    while (nlo < nhi && a[nlo] < med - k * sigma) nlo++;
    while (nhi > nlo && a[nhi - 1] > med + k * sigma) nhi--;
    if (nlo === lo && nhi === hi) break;
    lo = nlo; hi = nhi;
  }
  if (hi - lo > 0) med = a[lo + ((hi - lo) >> 1)];
  return { med, sigma };
}
