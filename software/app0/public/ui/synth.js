// 程序生成的星空："用合成数据体验一下"——现场生成一组合成 FITS（星空 + 遮光 + 白光 + 零秒），走完整流程。
// 全部是我们自己的代码产物，没有任何第三方图像。

function rng(seed) {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}
function gauss(r) {
  let u = 0, v = 0;
  while (u === 0) u = r();
  v = r();
  return Math.sqrt(-2 * Math.log(u)) * Math.cos(6.283185307 * v);
}

// 值噪声 + fbm
function hash2(x, y, s) {
  let h = (x * 374761393 + y * 668265263 + s * 2246822519) | 0;
  h = Math.imul(h ^ (h >>> 13), 1274126177);
  return ((h ^ (h >>> 16)) >>> 0) / 4294967296;
}
function vnoise(x, y, s) {
  const xi = Math.floor(x), yi = Math.floor(y), xf = x - xi, yf = y - yi;
  const u = xf * xf * (3 - 2 * xf), v = yf * yf * (3 - 2 * yf);
  const a = hash2(xi, yi, s), b = hash2(xi + 1, yi, s), c = hash2(xi, yi + 1, s), d = hash2(xi + 1, yi + 1, s);
  return a + (b - a) * u + (c - a) * v + (a - b - c + d) * u * v;
}
function fbm(x, y, s, oct = 5) {
  let sum = 0, amp = 0.5, f = 1;
  for (let o = 0; o < oct; o++) { sum += amp * vnoise(x * f, y * f, s + o * 17); f *= 2.03; amp *= 0.5; }
  return sum;
}
const sstep = (a, b, x) => { const t = Math.min(1, Math.max(0, (x - a) / (b - a))); return t * t * (3 - 2 * t); };

// 场景：星云两层（氢 α 红、氧 III 青）+ 星表。坐标单位为"场景像素"，margin 用来容纳抖动。
export function makeScene(W, H, seed = 2264, margin = 24) {
  const r = rng(seed);
  const SW = W + 2 * margin, SH = H + 2 * margin;
  const gw = Math.ceil(SW / 2), gh = Math.ceil(SH / 2);
  const ha = new Float32Array(gw * gh), o3 = new Float32Array(gw * gh);
  const cx = 0.56, cy = 0.46;
  for (let y = 0; y < gh; y++) for (let x = 0; x < gw; x++) {
    const u = x / gw, v = y / gh, sc = 3.2 / Math.max(gw, gh) * gw;
    const n1 = fbm(u * sc, v * sc * gh / gw, 11);
    const n2 = fbm(u * sc * 1.7 + 5, v * sc * 1.7 * gh / gw, 29);
    const dust = sstep(0.52, 0.72, fbm(u * sc * 2.2 + 9, v * sc * 2.2 * gh / gw, 47));
    const dx = (u - cx) * 1.3, dy = v - cy;
    const env = Math.exp(-(dx * dx + dy * dy) / 0.09);
    const env2 = Math.exp(-((u - cx - 0.04) ** 2 + (v - cy + 0.03) ** 2) / 0.025);
    const i = y * gw + x;
    ha[i] = env * sstep(0.32, 0.8, n1) * (1 - 0.75 * dust) + 0.15 * env * n2;
    o3[i] = env2 * sstep(0.38, 0.85, n2) * (1 - 0.6 * dust);
  }
  const stars = [];
  const N = Math.round(SW * SH / 2600);
  for (let k = 0; k < N; k++) {
    const t = r();
    const flux = 40 * Math.pow(1 - r() * 0.9995, -1.25); // 幂律：少量亮星
    const temp = r();
    stars.push({ x: r() * SW, y: r() * SH, flux, col: temp < 0.25 ? [1, 0.82, 0.62] : temp < 0.7 ? [1, 0.95, 0.88] : [0.78, 0.88, 1], t });
  }
  // 灰尘阴影（甜甜圈），只在传感器坐标，用于平场演示
  const dusts = Array.from({ length: 3 }, () => ({ x: 0.15 + r() * 0.7, y: 0.15 + r() * 0.7, r: 0.025 + r() * 0.02 }));
  return { W, H, margin, SW, SH, gw, gh, ha, o3, stars, dusts };
}

function nebAt(sc, arr, x, y) {
  const gx = x / 2, gy = y / 2;
  const x0 = Math.max(0, Math.min(sc.gw - 2, gx | 0)), y0 = Math.max(0, Math.min(sc.gh - 2, gy | 0));
  const fx = gx - x0, fy = gy - y0, i = y0 * sc.gw + x0;
  return (arr[i] * (1 - fx) + arr[i + 1] * fx) * (1 - fy) + (arr[i + sc.gw] * (1 - fx) + arr[i + sc.gw + 1] * fx) * fy;
}

function opticsAt(sc, x, y) {
  const u = x / sc.W - 0.5, v = y / sc.H - 0.5;
  let f = 1 - 0.55 * (u * u + v * v) * 2;
  for (const d of sc.dusts) {
    const rr = Math.hypot(x / sc.W - d.x, (y / sc.H - d.y) * sc.H / sc.W);
    const ring = Math.exp(-(((rr - d.r) / (d.r * 0.35)) ** 2));
    f *= 1 - 0.12 * ring - (rr < d.r ? 0.05 : 0);
  }
  return f;
}

// 渲染一帧传感器数据（ADU，float）。bayer=true 时输出 RGGB 单平面；否则输出 RGB 三平面。
// o: { dx, dy, sky, grad, neb, starScale, seeing, noise, optics, read, bias, dark, hot, seed }
export function renderFrame(sc, o) {
  const { W, H, margin } = sc;
  const r = rng(o.seed ?? 1);
  const planes = o.bayer ? [new Float32Array(W * H)] : [new Float32Array(W * H), new Float32Array(W * H), new Float32Array(W * H)];
  const starBuf = [new Float32Array(W * H), new Float32Array(W * H), new Float32Array(W * H)];
  if (o.starScale > 0) {
    const sig = (o.seeing ?? 1.5), R = Math.ceil(sig * 3.5);
    for (const s of sc.stars) {
      const sx = s.x - margin + (o.dx || 0), sy = s.y - margin + (o.dy || 0);
      if (sx < -R || sy < -R || sx > W + R || sy > H + R) continue;
      const amp = s.flux * o.starScale / (2 * Math.PI * sig * sig) * 60;
      const rr = Math.min(R * 3, Math.ceil(R + Math.log10(1 + amp / 300) * sig * 2));
      for (let y = Math.max(0, Math.floor(sy - rr)); y <= Math.min(H - 1, Math.ceil(sy + rr)); y++) {
        for (let x = Math.max(0, Math.floor(sx - rr)); x <= Math.min(W - 1, Math.ceil(sx + rr)); x++) {
          const d2 = (x - sx) ** 2 + (y - sy) ** 2;
          const v = amp * (Math.exp(-d2 / (2 * sig * sig)) + 0.02 * Math.exp(-d2 / (2 * (sig * 4) ** 2)));
          const i = y * W + x;
          starBuf[0][i] += v * s.col[0]; starBuf[1][i] += v * s.col[1]; starBuf[2][i] += v * s.col[2];
        }
      }
    }
  }
  const neb = o.neb ?? 1, sky = o.sky ?? 0, grad = o.grad ?? 0, noise = o.noise ?? 1;
  const bias = o.bias ?? 0, darkLvl = o.dark ?? 0, read = o.read ?? 0;
  const ddx = Math.round(o.dx || 0), ddy = Math.round(o.dy || 0);
  const hotR = rng(777); // 固定的热像素图样（每帧同一位置）
  const hot = new Map();
  if (o.hot) for (let k = 0; k < W * H * 0.0006; k++) hot.set((hotR() * W * H) | 0, 800 + hotR() * 12000);
  for (let y = 0; y < H; y++) for (let x = 0; x < W; x++) {
    const i = y * W + x;
    const fx = x + margin - ddx, fy = y + margin - ddy;
    const h = neb ? nebAt(sc, sc.ha, fx, fy) * neb : 0;
    const q = neb ? nebAt(sc, sc.o3, fx, fy) * neb : 0;
    const g = sky * (1 + grad * ((x / W) * 0.8 + (1 - y / H) * 0.6 - 0.7));
    const opt = o.optics ? opticsAt(sc, x, y) : 1;
    // 每个颜色通道的信号（ADU）
    const sigR = (g * 1.08 + h * 1.0 + q * 0.08 + starBuf[0][i]) * opt;
    const sigG = (g * 1.0 + h * 0.10 + q * 0.75 + starBuf[1][i]) * opt;
    const sigB = (g * 0.82 + h * 0.06 + q * 0.85 + starBuf[2][i]) * opt;
    const add = bias + darkLvl + (o.hot ? (hot.get(i) || 0) : 0);
    if (o.bayer) {
      const sig = (y & 1) ? ((x & 1) ? sigB : sigG) : ((x & 1) ? sigG : sigR);
      const n = noise * Math.sqrt(Math.max(0, sig) + read * read);
      planes[0][i] = sig + add + gauss(r) * n;
    } else {
      const s3 = [sigR, sigG, sigB];
      for (let c = 0; c < 3; c++) planes[c][i] = s3[c] + add + (noise ? gauss(r) * noise * Math.sqrt(Math.max(0, s3[c]) + read * read) : 0);
    }
  }
  return planes;
}

// ---------- 合成 FITS 样例 ----------

function card(key, val, comment = "") {
  let v;
  if (typeof val === "string") v = ("'" + val.replace(/'/g, "''").padEnd(8) + "'").padEnd(20);
  else if (typeof val === "boolean") v = (val ? "T" : "F").padStart(20);
  else v = String(val).padStart(20);
  return (key.padEnd(8) + "= " + v + (comment ? " / " + comment : "")).slice(0, 80).padEnd(80);
}
function fits16(plane, W, H, extra) {
  const cards = [card("SIMPLE", true), card("BITPIX", 16), card("NAXIS", 2), card("NAXIS1", W), card("NAXIS2", H),
    card("BZERO", 32768), card("BSCALE", 1)];
  for (const [k, v] of Object.entries(extra)) cards.push(card(k, v));
  cards.push(card("COMMENT", "Synthetic data generated by 0hao-app (not a real observation)").slice(0, 80));
  cards.push("END".padEnd(80));
  const hdrLen = Math.ceil(cards.length / 36) * 2880;
  const out = new Uint8Array(hdrLen + Math.ceil((W * H * 2) / 2880) * 2880);
  const head = cards.join("").padEnd(hdrLen);
  for (let i = 0; i < hdrLen; i++) out[i] = head.charCodeAt(i);
  const dv = new DataView(out.buffer, hdrLen);
  for (let i = 0; i < W * H; i++) {
    const v = Math.max(0, Math.min(65535, Math.round(plane[i])));
    dv.setInt16(i * 2, v - 32768);
  }
  return out;
}

const tick = () => new Promise((r) => setTimeout(r, 0));

// 生成合成样例：返回 File[]，onProgress(i, n)
export async function makeSampleFiles(onProgress = () => {}, { W = 1440, H = 1080, lights = 12, darks = 5, flats = 5, biases = 3 } = {}) {
  const sc = makeScene(W, H, 2264, 30);
  const files = [];
  const total = lights + darks + flats + biases;
  let done = 0;
  const r = rng(99);
  const common = { INSTRUME: "Synthetic CMOS", BAYERPAT: "RGGB", XBAYROFF: 0, YBAYROFF: 0, GAIN: 120, ROWORDER: "TOP-DOWN" };
  const pad = (n) => String(n).padStart(4, "0");
  for (let k = 0; k < lights; k++) {
    onProgress(done++, total); await tick();
    const cloudy = k === 7;
    const pl = renderFrame(sc, {
      bayer: true, dx: (r() - 0.5) * 30, dy: (r() - 0.5) * 30, sky: cloudy ? 1500 : 820, grad: 0.35,
      neb: 260, starScale: cloudy ? 0.06 : 1, seeing: 1.35 + r() * 0.15, noise: 1, optics: true, read: 3.5,
      bias: 500, dark: 25, hot: true, seed: 1000 + k,
    });
    const name = `Light_SYN-1_300s_${pad(k + 1)}.fits`;
    files.push(new File([fits16(pl[0], W, H, { ...common, IMAGETYP: "Light Frame", OBJECT: "Synthetic Nebula SYN-1", EXPTIME: 300 })], name, { type: "application/fits" }));
  }
  for (let k = 0; k < darks; k++) {
    onProgress(done++, total); await tick();
    const pl = renderFrame(sc, { bayer: true, starScale: 0, neb: 0, sky: 0, noise: 1, read: 3.5, bias: 500, dark: 25, hot: true, seed: 2000 + k });
    files.push(new File([fits16(pl[0], W, H, { ...common, IMAGETYP: "Dark Frame", EXPTIME: 300 })], `Dark_300s_${pad(k + 1)}.fits`, { type: "application/fits" }));
  }
  for (let k = 0; k < flats; k++) {
    onProgress(done++, total); await tick();
    const pl = renderFrame(sc, { bayer: true, starScale: 0, neb: 0, sky: 22000, grad: 0, noise: 1, optics: true, read: 3.5, bias: 500, seed: 3000 + k });
    files.push(new File([fits16(pl[0], W, H, { ...common, IMAGETYP: "Flat Frame", EXPTIME: 0.07 })], `Flat_70ms_${pad(k + 1)}.fits`, { type: "application/fits" }));
  }
  for (let k = 0; k < biases; k++) {
    onProgress(done++, total); await tick();
    const pl = renderFrame(sc, { bayer: true, starScale: 0, neb: 0, sky: 0, noise: 1, read: 3.5, bias: 500, seed: 4000 + k });
    files.push(new File([fits16(pl[0], W, H, { ...common, IMAGETYP: "Bias Frame", EXPTIME: 0.0001 })], `Bias_${pad(k + 1)}.fits`, { type: "application/fits" }));
  }
  onProgress(total, total);
  return files;
}
