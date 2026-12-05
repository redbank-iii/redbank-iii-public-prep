// 总流程 runPipeline(groups, load, opts, log, progress, signal)
import { readInfo, readRows } from "./fits.js";
import { normalizeFlat, findDefects } from "./calib.js";
import { parsePattern } from "./debayer.js";
import { matchStars, IDENTITY } from "./align.js";
import { sampleGrid } from "./stars.js";
import { median, select, sampleStats } from "./stats.js";
import { frameMeta, frameTime, isoToMjd, groupBy, darkKey, chooseDark, chooseFlatDark, healthChecks, summarizeChecks, medianOf } from "./calplan.js";
import { headerRaDec, sepDeg, fieldOfView, meanLevel, roundT, buildWCS, WCS_KEYS, planSegments, qualityOf } from "./meta.js";
import { createPool, defaultThreads } from "./pool.js";
import { abortError } from "./stack.js";
import {
  cropBox, cropPlane, removeBackground, colorCalibrate, skyLevels, synthHOO, scnr, denoiseRGB, waveletDenoise,
  stretchRGB, quickStretch, thumbnail, lum,
} from "./post.js";

export const KERNEL_VERSION = "1.1.0";

const DEFAULTS = {
  threads: 0,            // 0 = 自动
  bandMB: 64,            // 每个行带缓冲上限（MB）
  memoryMB: 0,           // 行带缓冲总预算（MB），0 = 自动（浏览器按 deviceMemory，node 3072）
  reject: true, sigmaLow: 4, sigmaHigh: 3,
  weighting: "noise",    // noise | none
  normalize: "local",    // local | global | none
  minStarsFrac: 0.35, maxFwhmRatio: 1.6, maxRms: 1.0,
  crop: true,
  gradient: true, gradientDegree: 2,
  color: true, palette: "auto", scnr: "auto",
  denoise: 1.0,
  targetBg: 0.16, targetMedian: 0.2, saturation: 1.15, blackSigma: 2.5, linkMix: 1,
  haInGreen: 0.3, oiiiBoost: 1,
  previewRaw: true,
};

const DUALBAND = /ha.?o3|hao3|h.?a.?o.?iii|duo|dual|l-?e?nhance|l-?extreme|l-?ultimate|alp-?t|nbz|quad|tri.?band|nb ?1|cls-ccd|uhc/i;

class UserError extends Error { constructor(m) { super(m); this.name = "UserError"; } }

// 浏览器默认读取：File/Blob 的字节区间
export function defaultLoad(item, start, end) {
  if (!item?.file) throw new UserError("文件对象丢失，请重新选择文件后再试。");
  return (start === undefined ? item.file : item.file.slice(start, end)).arrayBuffer();
}

// 把任意异常转成给用户看的中文说明 { code, msg }
export function friendlyError(err) {
  const m = String(err?.message || err || "");
  if (err?.name === "AbortError") return { code: "cancelled", msg: "已取消。" };
  if (err instanceof UserError || err?.name === "UserError") return { code: "data", msg: m };
  if (/allocation|out of memory|Invalid typed array length|Array buffer|memory/i.test(m) || err instanceof RangeError)
    return { code: "memory", msg: "内存不够，处理没能完成。建议关闭其它标签页或程序后重试；如果帧数很多，可以在高级选项里把\"线程数\"调低，或分两批处理。" };
  if (/NotReadable|NotFound|could not be read|permission/i.test(m))
    return { code: "read", msg: "有文件读不出来（可能已被移动、删除，或在网盘里还没下载到本地）。请确认文件都在本机后重新选择。" };
  return { code: "internal", msg: `处理时出了意外错误：${m}。可以先试试关闭高级选项里的降噪或减少帧数；如果反复出现，请下载日志反馈给我们。` };
}
const fail = (msg) => { throw new UserError(msg); };

// 主校准帧放在 SharedArrayBuffer 里（node 与跨源隔离的浏览器），子线程共享同一份内存，不按线程复制
const canShare = typeof SharedArrayBuffer !== "undefined" && (typeof window === "undefined" && typeof self === "undefined" ? true : !!globalThis.crossOriginIsolated);
function sharedF32(n) { return canShare ? new Float32Array(new SharedArrayBuffer(n * 4)) : new Float32Array(n); }
// 满幅（饱和）电平：整数 FITS 按位数；浮点按 SATURATE/DATAMAX，否则按 1（0–1 归一化）或 65535
function fullScale(info) {
  const h = info.hdr || {};
  const sat = +h.SATURATE || +h.DATAMAX || 0;
  if (sat > 0) return sat;
  if (info.bitpix === 8) return 255 * info.bscale + info.bzero;
  if (info.bitpix === 16) return (info.bzero >= 32768 ? 65535 : 32767) * info.bscale + (info.bzero >= 32768 ? 0 : info.bzero);
  if (info.bitpix === 32) return info.bzero >= 2147483648 ? 4294967295 : 2147483647;
  return 65535;
}

// 并发受限地执行 tasks（返回 Promise 的函数），最多 conc 个同时进行；保持结果顺序无关（调用方按下标写入）
async function runLimited(tasks, conc) {
  let next = 0;
  const worker = async () => { while (next < tasks.length) { const k = next++; await tasks[k](); } };
  await Promise.all(Array.from({ length: Math.max(1, Math.min(conc, tasks.length)) }, worker));
}
function memoryBudgetMB(opts) {
  if (opts.memoryMB > 0) return opts.memoryMB;
  const dm = typeof navigator !== "undefined" && navigator.deviceMemory;
  return dm ? Math.max(512, Math.min(3072, dm * 1024 * 0.4)) : 3072;
}

function bandsFor(H, rows) {
  const out = [];
  for (let y = 0; y < H; y += rows) out.push([y, Math.min(H, y + rows)]);
  return out;
}

export async function runPipeline(groups, load, opts = {}, log = () => {}, progress = () => {}, signal = undefined) {
  opts = { ...DEFAULTS, ...opts };
  if (opts.denoise === true) opts.denoise = 1;
  if (!load) load = defaultLoad;
  const { lights = [], darks = [], flats = [], biases = [] } = groups || {};
  if (!lights.length) fail("没有找到亮场（星空照片）。请把拍摄目标的 FITS 文件一起拖进来；暗场/平场/偏置场是可选的。");
  if (lights.length < 2) fail("至少需要 2 张亮场才能叠加。请多选几张同一目标的照片。");
  const T0 = Date.now(), timings = {}, history = [];
  let tStage = Date.now();
  const stageDone = (name) => { timings[name] = (Date.now() - tStage) / 1000; tStage = Date.now(); };
  const check = () => { if (signal?.aborted) throw abortError(); };
  const onStage = typeof opts.onStage === "function" ? opts.onStage : () => {};
  const report = { frames: [], used: 0, rejected: 0, kernel: KERNEL_VERSION };
  const timeWarn = new Map();
  let segOut = null;

  // ---------- 读取头信息 ----------
  progress(0.005, "读取文件信息", "masters");
  const infoOf = async (it) => {
    try { return await readInfo(it, load); } catch (e) { return { error: e.message }; }
  };
  const lightInfos = [];
  for (const it of lights) { check(); lightInfos.push(await infoOf(it)); }
  const okIdx = lightInfos.map((inf, i) => (inf.error ? -1 : i)).filter((i) => i >= 0);
  if (!okIdx.length) fail("所有亮场都读不了：" + lightInfos[0].error + "。请确认文件是完整的 FITS（.fit/.fits）。");
  // 以最常见的尺寸为准
  const sizeKey = (inf) => `${inf.w}x${inf.h}x${inf.np}`;
  const counts = new Map();
  for (const i of okIdx) counts.set(sizeKey(lightInfos[i]), (counts.get(sizeKey(lightInfos[i])) || 0) + 1);
  const mainKey = [...counts].sort((a, b) => b[1] - a[1] || (a[0] < b[0] ? -1 : 1))[0][0];
  const refIdx0 = okIdx.find((i) => sizeKey(lightInfos[i]) === mainKey);
  const refInfo = lightInfos[refIdx0];
  const W = refInfo.w, H = refInfo.h, nPlanes = refInfo.np >= 3 ? 3 : 1;
  const hdr0 = refInfo.hdr;
  const pattern = nPlanes === 1 ? String(hdr0.BAYERPAT || hdr0.COLORTYP || "").toUpperCase().trim() : "";
  const ox = (hdr0.XBAYROFF | 0) & 1, oy = (hdr0.YBAYROFF | 0) & 1;
  const fc = /^[RGB]{4}$/.test(pattern) ? parsePattern(pattern, ox, oy) : null;
  const isColor = !!fc || nPlanes === 3;
  // 行序：本内核按文件存储顺序处理；显示时第一行在上（与 Siril/GraXpert 对这类数据的显示一致）
  const rowOrder = String(hdr0.ROWORDER || "").toUpperCase();
  const displayFlip = rowOrder === "BOTTOM-UP";
  log(`图像 ${W}×${H}，${fc ? `彩色相机（拜耳 ${pattern}）` : nPlanes === 3 ? "已是彩色 RGB" : "黑白相机"}`);
  history.push(`0hao-app kernel ${KERNEL_VERSION}`);
  history.push(`Input: ${lights.length} lights, ${darks.length} darks, ${flats.length} flats, ${biases.length} biases; ${W}x${H} ${fc ? "CFA " + pattern : nPlanes === 3 ? "RGB" : "mono"}`);
  for (const i of lightInfos.keys()) {
    const inf = lightInfos[i];
    if (inf.error) report.frames.push({ name: lights[i].name, ok: false, why: "读取失败：" + inf.error });
    else if (sizeKey(inf) !== mainKey) report.frames.push({ name: lights[i].name, ok: false, why: `尺寸 ${inf.w}×${inf.h} 与多数帧（${W}×${H}）不一致` });
  }

  // ---------- 并行池 ----------
  const threads = opts.threads > 0 ? opts.threads : defaultThreads();
  const allItems = [...lights, ...darks, ...flats, ...biases];
  const pool = await createPool({ threads, load, items: allItems, signal, log });
  log(pool.inline ? "单线程处理" : `并行处理：${pool.size} 个线程`);
  try {
    // ---------- 主校准帧（按曝光/增益/温度匹配） ----------
    stageDone("scan");
    const lm0 = frameMeta(hdr0, lights[refIdx0].name);
    const calGroup = async (items) => {
      const infos = [], metas = [], names = [];
      for (const it of items) { check(); const inf = await infoOf(it); infos.push(inf); metas.push(inf.error ? frameMeta({}, it.name) : frameMeta(inf.hdr, it.name)); names.push(it.name); }
      return { items, infos, metas, names };
    };
    const D = await calGroup(nPlanes === 1 ? darks : []), F = await calGroup(nPlanes === 1 ? flats : []), B = await calGroup(nPlanes === 1 ? biases : []);
    if (nPlanes !== 1 && (darks.length || flats.length || biases.length)) log("已去拜耳的 RGB 数据：不做暗场/平场/偏置校准（这类文件通常已由相机或软件校准过）");
    const usable = (G, i) => !G.infos[i].error && G.infos[i].w === W && G.infos[i].h === H && G.infos[i].np === 1;
    const flipOf = (G, i) => { const a = G.metas[i].rowOrder, b = lm0.rowOrder; return !!(a && b && a !== b); };
    for (const [G, label] of [[D, "暗场"], [F, "平场"], [B, "偏置场"]]) G.infos.forEach((inf, i) => { if (inf.error) log(`跳过读不了的${label}：${G.names[i]}（${inf.error}）`); });
    // 合成：idx 为 G 中要用的帧下标
    const buildMaster = async (G, idx, label, extra = {}) => {
      idx = idx.filter((i) => usable(G, i));
      if (!idx.length) return null;
      const use = idx.map((i) => G.items[i]), useInf = idx.map((i) => G.infos[i]), flips = idx.map((i) => flipOf(G, i));
      const rows = Math.max(8, Math.min(H, Math.floor((opts.bandMB * 1e6) / (use.length * W * 4))));
      const bands = bandsFor(H, rows);
      const out = sharedF32(W * H);
      let done = 0;
      const conc = Math.max(1, Math.floor(memoryBudgetMB(opts) * 0.5 / Math.max(1, (rows * W * 4 * (use.length + 2)) / 1e6)));
      await runLimited(bands.map(([y0, y1]) => async () => {
        const args = { items: use, infos: useInf, y0, y1, flips: flips.some(Boolean) ? flips : null };
        if (extra.scales) args.scales = idx.map((i) => extra.scales[i] ?? 1);
        if (extra.sub) args.sub = extra.sub.subarray(y0 * W, y1 * W).slice();
        else if (extra.pedestal) args.sub = new Float32Array((y1 - y0) * W).fill(extra.pedestal);
        const r = await pool.run("combineBand", args);
        out.set(r, y0 * W);
        progress(extra.p0 + (extra.p1 - extra.p0) * (++done / bands.length), `合成${label}（${use.length} 张）`, "masters");
      }), conc);
      const ms = idx.map((i) => G.metas[i]);
      const m = { data: out, n: use.length, exp: medianOf(ms.map((x) => x.exp)), temp: medianOf(ms.map((x) => x.temp)), gain: medianOf(ms.map((x) => x.gain)), offset: medianOf(ms.map((x) => x.offset)) };
      const st = sampleStats(out, 200000);
      m.median = st.med; m.noise = st.sigma;
      log(`${label}合成完毕（${use.length} 张${m.exp !== null ? `，${m.exp}s` : ""}${m.temp !== null ? `，${m.temp}°C` : ""}，sigma 裁剪平均）`);
      return m;
    };
    const biasIdx = B.items.map((_, i) => i).filter((i) => usable(B, i));
    const bias = biasIdx.length ? await buildMaster(B, biasIdx, "偏置场", { p0: 0.01, p1: 0.03 }) : null;
    check();
    // 暗场分组
    const dIdx = D.items.map((_, i) => i).filter((i) => usable(D, i));
    const darkGroups = groupBy(dIdx.map((i) => D.metas[i]), darkKey).map((gi) => {
      const idx = gi.map((k) => dIdx[k]), ms = idx.map((i) => D.metas[i]);
      return { idx, exp: medianOf(ms.map((m) => m.exp)), temp: medianOf(ms.map((m) => m.temp)), gain: ms[0].gain, offset: ms[0].offset };
    });
    // 亮场按（曝光、增益、offset）分组，每组挑暗场
    const candL = okIdx.filter((i) => sizeKey(lightInfos[i]) === mainKey);
    const lMetas = new Map(candL.map((i) => [i, frameMeta(lightInfos[i].hdr, lights[i].name)]));
    const lightGroups = groupBy(candL.map((i) => lMetas.get(i)), darkKey).map((gi) => {
      const idx = gi.map((k) => candL[k]), ms = idx.map((i) => lMetas.get(i));
      const meta = { ...ms[0], exp: medianOf(ms.map((m) => m.exp)), temp: medianOf(ms.map((m) => m.temp)) };
      return { idx, meta, dark: chooseDark(meta, darkGroups, !!bias) };
    });
    // 平场：滤镜与亮场一致的那些；平场暗场
    let fIdx = F.items.map((_, i) => i).filter((i) => usable(F, i));
    if (lm0.filter && fIdx.some((i) => F.metas[i].filter)) {
      const same = fIdx.filter((i) => F.metas[i].filter.toLowerCase() === lm0.filter.toLowerCase());
      if (same.length) fIdx = same;
    }
    const flatMeta = fIdx.length ? { exp: medianOf(fIdx.map((i) => F.metas[i].exp)), gain: F.metas[fIdx[0]].gain } : null;
    let flatDarkGroup = flatMeta ? chooseFlatDark(flatMeta, darkGroups) : null;
    // 与亮场同曝光的暗场组不当作平场暗场（平场曝光极短时才会碰巧相等）
    const usedGroups = new Set(lightGroups.map((g) => g.dark.group).filter(Boolean));
    if (flatDarkGroup) usedGroups.add(flatDarkGroup);
    const darkMasters = new Map();
    let gi = 0;
    for (const g of usedGroups) {
      const p0 = 0.03 + 0.05 * gi / usedGroups.size, p1 = 0.03 + 0.05 * (gi + 1) / usedGroups.size; gi++;
      darkMasters.set(g, await buildMaster(D, g.idx, g === flatDarkGroup && !lightGroups.some((l) => l.dark.group === g) ? "平场暗场" : "暗场", { p0, p1 }));
      check();
    }
    const unusedDarks = darkGroups.filter((g) => !usedGroups.has(g)).reduce((s, g) => s + g.idx.length, 0);
    // 平场
    let flat = null, flatStats = null;
    if (fIdx.length) {
      const fd = flatDarkGroup ? darkMasters.get(flatDarkGroup) : null;
      let subArr = fd?.data || bias?.data || null, pedestal = 0, flatBase = "none";
      if (fd) flatBase = "flat-dark"; else if (bias) flatBase = "bias";
      else if (darkMasters.size) {
        // 没有平场暗场/偏置：用最短曝光暗场的中位数近似基底
        const shortest = [...darkMasters.values()].filter(Boolean).sort((a, b) => (a.exp ?? 1e9) - (b.exp ?? 1e9))[0];
        if (shortest) { pedestal = shortest.median; flatBase = "dark-median"; log("没有平场暗场和偏置场：平场基底用暗场中位数近似"); }
      }
      const yMid = Math.max(0, (H >> 1) - 32), nMid = Math.min(64, H);
      const scales = new Array(F.items.length).fill(1);
      const fs = fullScale(F.infos[fIdx[0]]);
      const meds = [], sats = [];
      for (const i of fIdx) {
        const rows = await readRows(F.items[i], load, F.infos[i], flipOf(F, i) ? H - yMid - nMid : yMid, nMid);
        const a = new Float64Array(rows.length);
        let sat = 0;
        for (let k = 0; k < rows.length; k++) {
          const y = flipOf(F, i) ? yMid + nMid - 1 - Math.floor(k / W) : yMid + Math.floor(k / W), x = k % W;
          a[k] = rows[k] - (subArr ? subArr[y * W + x] : pedestal);
          if (rows[k] >= 0.98 * fs) sat++;
        }
        const m = select(a, a.length >> 1);
        scales[i] = m > 0 ? 1 / m : 1;
        meds.push(m); sats.push(sat / rows.length);
      }
      const base = subArr ? select(Float64Array.from(subArr.subarray(yMid * W, (yMid + nMid) * W).filter((_, k) => k % 7 === 0)), 0) : pedestal;
      const medRaw = median(meds) + (subArr ? sampleStats(subArr.subarray(yMid * W, (yMid + nMid) * W), 20000).med : pedestal);
      flatStats = { medianFrac: medRaw / fs, satFrac: median(sats), level: median(meds), fullScale: fs, base: flatBase };
      void base;
      const fm = await buildMaster(F, fIdx, "平场", { p0: 0.08, p1: 0.12, sub: subArr, pedestal, scales });
      if (fm) {
        const vg = normalizeFlat(fm.data, W, H, fc);
        flat = { ...fm, base: flatBase, vignette: vg };
        flatStats.vignette = vg;
      }
    }
    check();
    // 每个亮场组的校准数组
    const subs = [], setOf = new Map(), calPlan = [];
    for (const lg of lightGroups) {
      const d = lg.dark, dm = d.group ? darkMasters.get(d.group) : null;
      let sub = null, how;
      if (dm && d.mode === "scaled" && bias) {
        sub = sharedF32(W * H);
        const a = dm.data, b = bias.data, r = d.ratio;
        for (let i = 0; i < sub.length; i++) sub[i] = b[i] + (a[i] - b[i]) * r;
        how = `bias + (dark ${dm.exp}s - bias) x ${r.toFixed(4)}`;
      } else if (dm) { sub = dm.data; how = `master dark ${dm.exp}s (${dm.n})${d.mode === "nearest" ? " [exposure mismatch, unscaled]" : ""}`; }
      else if (bias) { sub = bias.data; how = `master bias (${bias.n})`; }
      else how = "none";
      const k = subs.length; subs.push(sub);
      for (const i of lg.idx) setOf.set(i, k);
      calPlan.push({ exp: lg.meta.exp, gain: lg.meta.gain, offset: lg.meta.offset, temp: lg.meta.temp, frames: lg.idx.length, dark: dm ? { exp: dm.exp, temp: dm.temp, n: dm.n, mode: d.mode, ratio: +d.ratio.toFixed(5) } : null, how });
      history.push(`Calibration set ${k} (${lg.idx.length} lights, ${lg.meta.exp ?? "?"}s): subtract ${how}${flat ? `; divide by master flat (${flat.n}, ${flat.base === "flat-dark" ? "flat-dark" : flat.base} subtracted, per-CFA normalized)` : ""}`);
    }
    if (!subs.some(Boolean)) log("没有暗场/偏置场：跳过减暗（热像素会靠坏点检测和叠加剔除处理）");
    if (!flat) log("没有平场：跳过暗角/灰尘校正");
    // 坏点表：热像素来自暗电流图（有偏置时用 暗场−偏置），冷像素来自平场
    const dm0 = lightGroups[0]?.dark.group ? darkMasters.get(lightGroups[0].dark.group) : null;
    let hotMap = dm0?.data || null;
    if (dm0 && bias) { hotMap = new Float32Array(W * H); for (let i = 0; i < hotMap.length; i++) hotMap[i] = dm0.data[i] - bias.data[i]; }
    const defects = nPlanes === 1 ? findDefects(hotMap, flat?.data, W, H, fc) : { list: new Uint32Array(0), nHot: 0, nCold: 0 };
    hotMap = null;
    if (defects.list.length) log(`坏点表：${defects.nHot} 个热像素、${defects.nCold} 个冷/死像素`);
    history.push(`Masters: sigma-clipped mean (3 sigma); bias ${bias ? bias.n : 0}, dark groups ${[...darkMasters.values()].filter(Boolean).map((m) => `${m.exp}s x${m.n}`).join(", ") || "none"}, flat ${flat ? flat.n : 0}`);
    history.push(`Cosmetic: defect map ${defects.nHot} hot/warm + ${defects.nCold} cold (replaced by same-colour neighbour median)`);
    // 体检
    let lightBg = null;
    try { const rows = await readRows(lights[refIdx0], load, refInfo, Math.max(0, (H >> 1) - 16), Math.min(32, H)); lightBg = sampleStats(rows, 50000).pct(0.2); } catch { /* 读失败时跳过 */ }
    const checks = healthChecks({
      lights: { metas: [...lMetas.values()], ref: lm0, w: W, h: H },
      darks: D, flats: F, biases: B,
      plan: { lightGroups, flatDark: flatDarkGroup, unusedDarks },
      stats: { flat: flatStats, bias: bias ? { median: bias.median, noise: bias.noise } : null, darkMaster: dm0 ? { median: dm0.median } : null, lightBg },
    });
    for (const c of checks) if (c.severity !== "info") log(`校准体检：${c.msg}`);
    report.calibration = {
      checks, summary: summarizeChecks(checks), plan: calPlan,
      masters: {
        bias: bias ? { n: bias.n, median: +bias.median.toFixed(3), noise: +bias.noise.toFixed(3), gain: bias.gain, offset: bias.offset } : null,
        darks: [...darkMasters.entries()].filter(([, m]) => m).map(([g, m]) => ({ n: m.n, exp: m.exp, temp: m.temp, gain: m.gain, offset: m.offset, median: +m.median.toFixed(3), role: g === flatDarkGroup && !lightGroups.some((l) => l.dark.group === g) ? "flat-dark" : "dark" })),
        flat: flat ? { n: flat.n, base: flat.base, exp: flatMeta.exp, filter: lm0.filter || null, medianFrac: +flatStats.medianFrac.toFixed(4), satFrac: +flatStats.satFrac.toFixed(5), vignette: +flat.vignette.toFixed(4) } : null,
        defects: { hot: defects.nHot, cold: defects.nCold },
      },
    };
    const ctx = {
      w: W, h: H, nPlanes, pattern, ox, oy, fc: fc ? Array.from(fc) : null,
      demosaic: opts.demosaic || "default", adaptiveDemosaic: opts.adaptiveDemosaic ?? {}, lap: opts.demosaicLap ?? 0.125, chromaSmooth: opts.chromaSmooth === true ? 1 : +opts.chromaSmooth || 0, interp: opts.interp || "lanczos3",
      subs, flat: flat?.data ?? null, defects: defects.list,
    };
    await pool.init(ctx);
    stageDone("masters");

    // ---------- 逐帧分析 ----------
    const cand = okIdx.filter((i) => sizeKey(lightInfos[i]) === mainKey);
    let doneA = 0;
    const analyses = await Promise.all(cand.map(async (i) => {
      const r = await pool.run("analyze", { item: lights[i], info: lightInfos[i], cal: setOf.get(i) ?? 0 }).catch((e) => {
        if (e.name === "AbortError") throw e;
        return { error: e.message };
      });
      progress(0.12 + 0.28 * (++doneA / cand.length), `检查第 ${doneA}/${cand.length} 张`, "inspect");
      return { i, ...r };
    }));
    check();
    stageDone("analyze");

    // ---------- 质检 + 选参考帧 ----------
    // 先只排除读不出、星太少的帧；与参考帧配准后，再结合背景亮度、透明度（星点流量比）、星点形状判断原因
    const objOf = (a) => String(lightInfos[a.i].hdr.OBJECT || "").trim().toUpperCase().replace(/\s+/g, " ");
    const objCount = new Map();
    for (const a of analyses) { const o = objOf(a); if (o) objCount.set(o, (objCount.get(o) || 0) + 1); }
    const mainObj = [...objCount].sort((x, y) => y[1] - x[1] || (x[0] < y[0] ? -1 : 1))[0]?.[0] || "";
    const radec = (a) => headerRaDec(lightInfos[a.i].hdr);
    for (const a of analyses) {
      if (a.error) a.why = /截断|truncat/i.test(a.error) ? "文件不完整（可能没有拷贝完或已损坏）" : "读取失败：" + a.error;
      else if (mainObj && objOf(a) && objOf(a) !== mainObj) { a.why = `拍摄目标是"${lightInfos[a.i].hdr.OBJECT}"，与多数帧（${mainObj}）不是同一个目标/天区`; a.code = "OTHER_TARGET"; }
    }
    const okA = analyses.filter((a) => !a.why);
    if (!okA.length) {
      if (analyses.every((a) => a.error && /截断|truncat/i.test(a.error))) fail("所有亮场的图像数据都不完整（文件可能没有拷贝完或已损坏）。请重新从相机/电脑拷贝原始文件后再试。");
      if (analyses.every((a) => a.error)) fail("所有亮场都读不出图像数据：" + analyses[0].error + "。请确认文件是完整的 FITS。");
      fail("所有亮场都不是同一个目标，无法叠加。请只选同一目标的照片。");
    }
    const medStars = median(okA.map((a) => a.total)), medFwhm = median(okA.map((a) => a.fwhm || 0)), medRound = median(okA.map((a) => a.round || 0));
    const medLevel = median(okA.map((a) => meanLevel(a))), medNoise = median(okA.map((a) => a.sigmaPix || 0));
    const hasStars = (a) => a.stars && a.stars.length >= 8;
    // 天区中心（头里的 RA/DEC），用于判断"不同目标"
    const rdList = okA.map(radec).filter(Boolean);
    const rdMain = rdList.length ? { ra: median(rdList.map((r) => r.ra)), dec: median(rdList.map((r) => r.dec)) } : null;
    const fovDeg = fieldOfView(hdr0, W, H);
    // 参考帧：星多、星点锐、噪声低（只在星数正常的帧里选）
    const score = (a) => a.total / (a.fwhm * a.fwhm) / (a.sigmaPix || 1);
    const refPool = okA.filter((a) => hasStars(a) && a.total >= medStars * opts.minStarsFrac && a.fwhm <= medFwhm * opts.maxFwhmRatio && (!rdMain || !radec(a) || sepDeg(radec(a), rdMain) < 0.5 * fovDeg));
    if (!refPool.length) {
      fail(okA.some(hasStars) ? "没有合格的亮场（都受云/失焦/跟踪问题影响）。可以在高级选项里放宽质检阈值再试。" : "所有亮场里都几乎找不到星。可能原因：有云、失焦、镜头盖没开，或选错了文件。请检查照片后重试。");
    }
    const ref = refPool.reduce((x, y) => (score(y) > score(x) ? y : x));
    const refItem = lights[ref.i];
    if (fc) {
      const g = ref.starColor && opts.preWB !== false ? [1 / ref.starColor[0], 1, 1 / ref.starColor[2]].map((v) => Math.min(16, Math.max(1 / 16, v))) : [1, 1, 1];
      await pool.broadcast("setCtx", { cfaGain: g, unit: ref.sigmaPix > 0 ? ref.sigmaPix : 1 });
      history.push(`Demosaic pre-white-balance (star colour of reference): R x${g[0].toFixed(4)}, B x${g[2].toFixed(4)}`);
    }
    log(`参考帧：${refItem.name}（${ref.total} 颗星，星点 ${ref.fwhm.toFixed(2)}px）`);

    // ---------- 对齐 + 判定 ----------
    progress(0.41, "对齐", "stack");
    const frames = [];
    for (const a of analyses) {
      const it = lights[a.i];
      const hdr = lightInfos[a.i].hdr || {};
      const rec = { name: it.name, stars: a.total ?? 0, fwhm: a.fwhm ? +a.fwhm.toFixed(2) : null };
      if (!lightInfos[a.i].error) {
        const t = frameTime(hdr);
        rec.time = t;
        if (t.warn) timeWarn.set(t.warn, (timeWarn.get(t.warn) || 0) + 1);
      }
      report.frames.push(rec);
      if (a.why) { rec.ok = false; rec.why = a.why; rec.code = a.code || (a.error ? "READ" : "OTHER"); continue; }
      const lvl = meanLevel(a), bright = medLevel > 0 && lvl > 2 * medLevel && (a.sigmaPix || 0) > 1.3 * medNoise;
      const m = !hasStars(a) ? null : a === ref ? { T: IDENTITY, matched: a.stars.length, rms: 0, fluxRatio: 1 } : matchStars(ref.stars, a.stars);
      Object.assign(rec, { round: a.round != null ? +a.round.toFixed(3) : null, noise: a.sigmaPix ? +a.sigmaPix.toFixed(2) : null, level: a.level ? a.level.map((x) => +x.toFixed(1)) : null });
      const rd = radec(a), far = rd && rdMain && sepDeg(rd, rdMain) > 0.5 * fovDeg;
      const reject = (code, why) => { rec.ok = false; rec.code = code; rec.why = why; };
      if (!m) {
        if (far) reject("OTHER_TARGET", `头里的指向（RA ${rd.ra.toFixed(2)}°, Dec ${rd.dec.toFixed(2)}°）与多数帧相差 ${sepDeg(rd, rdMain).toFixed(1)}°，不是同一片天区`);
        else if (!hasStars(a)) reject(bright ? "BRIGHT_SKY" : "NO_STARS", bright ? `背景亮度是正常帧的 ${(lvl / medLevel).toFixed(1)} 倍，星几乎看不到（天亮、月光或灯光）` : "几乎没有星（可能有云、失焦或镜头盖没开）");
        else if (a.total < medStars * opts.minStarsFrac) reject(bright ? "BRIGHT_SKY" : "CLOUDS", bright ? `背景亮度是正常帧的 ${(lvl / medLevel).toFixed(1)} 倍、星数只有 ${Math.round(100 * a.total / medStars)}%（天亮、月光或灯光）` : `星数只有中位数的 ${Math.round(100 * a.total / medStars)}%，且对不上参考帧（可能有云）`);
        else reject("NO_MATCH", "对不上参考帧的星（可能拍的不是同一片天区，或画面严重变形）");
        continue;
      }
      const transp = m.fluxRatio > 0 ? 1 / m.fluxRatio : 1;
      rec.transparency = +transp.toFixed(3);
      if (a.total < medStars * opts.minStarsFrac) {
        if (bright) reject("BRIGHT_SKY", `背景亮度是正常帧的 ${(lvl / medLevel).toFixed(1)} 倍，星数只有 ${Math.round(100 * a.total / medStars)}%（天亮、月光或灯光）`);
        else if (a.fwhm > medFwhm * opts.maxFwhmRatio) reject("BLUR", `星点偏胖 ${a.fwhm.toFixed(1)}px、星数只有 ${Math.round(100 * a.total / medStars)}%（失焦、结露或抖动）`);
        else reject("CLOUDS", `星数只有中位数的 ${Math.round(100 * a.total / medStars)}%，星点亮度只有参考帧的 ${Math.round(100 * transp)}%（有云或薄雾）`);
        continue;
      }
      if (a.fwhm > medFwhm * opts.maxFwhmRatio) { reject("BLUR", `星点偏胖 ${a.fwhm.toFixed(1)}px（中位数 ${medFwhm.toFixed(1)}px，可能抖动或失焦）`); continue; }
      if (a.round < Math.min(0.6, medRound * 0.75)) { reject("TRAILED", "星点被拉长（可能跟踪出错或有风）"); continue; }
      if (m.rms > opts.maxRms) { reject("ALIGN", `对齐误差偏大 ${m.rms.toFixed(2)}px`); continue; }
      const scale = opts.normalize === "none" ? 1 : m.fluxRatio;
      const sig = Math.max(a.sigmaPix || 0, 1e-30) * scale;
      const weight = opts.weighting === "none" ? 1 : 1 / (sig * sig);
      frames.push({ a, item: it, info: lightInfos[a.i], T: m.T, scale, weight, sigma: a.sigmaPix, rec, m });
      const rot = Math.atan2(m.T.d, m.T.a) * 180 / Math.PI;
      Object.assign(rec, { sig: a.sigma.map((x) => +x.toFixed(2)), ok: true, matched: m.matched, rms: +m.rms.toFixed(3), dx: +m.T.c.toFixed(1), dy: +m.T.f.toFixed(1), rot: +rot.toFixed(2), scale: +scale.toFixed(3), T: roundT(m.T) });
    }
    if (frames.length < 2) fail(`只有 ${frames.length} 张亮场能用，至少需要 2 张。请查看详情里每张被剔除的原因。`);
    const wmax = Math.max(...frames.map((f) => f.weight));
    for (const f of frames) { f.weight /= wmax; f.rec.weight = +f.weight.toFixed(3); }
    // 每通道权重：1/(scale·σ_c)²（σ_c 为该帧该通道背景噪声），各通道最大为 1
    if (opts.weighting !== "none" && frames[0].a.sigma?.length > 1) {
      const ncw = frames[0].a.sigma.length;
      for (const f of frames) f.weightC = f.a.sigma.map((sg) => 1 / Math.max(1e-30, (sg * f.scale) ** 2));
      for (let c = 0; c < ncw; c++) { const m = Math.max(...frames.map((f) => f.weightC[c])); for (const f of frames) f.weightC[c] /= m; }
      for (const f of frames) f.rec.weightC = f.weightC.map((x) => +x.toFixed(3));
    }
    report.frames.sort((x, y) => x.name.localeCompare(y.name));
    report.used = frames.length;
    report.rejected = report.frames.length - frames.length;
    report.reference = refItem.name;
    log(`对齐完成：可用 ${frames.length} 张，剔除 ${report.rejected} 张`);
    history.push(`Registration: triangle matching + affine least squares; reference ${refItem.name}; median rms ${median(frames.map((f) => f.m.rms)).toFixed(3)} px`);
    // 时间提示
    const timeMsgs = { MISSING: "头里没有观测时间（DATE-OBS 等）", LOCAL_ONLY: "只有本地时间（DATE-LOC），没有 UTC", NO_EXPTIME: "没有曝光时间，中点时间按开始时间计", LOCAL_TIMESYS: "TIMESYS 标为本地时间" };
    report.timeChecks = [...timeWarn].map(([code, n]) => ({ code: "TIME_" + code, severity: code === "NO_EXPTIME" ? "info" : "warn", count: n, msg: `${n} 张亮场${timeMsgs[code] || code}`, advice: "时域/变星测光需要准确的 UTC 时间：请在采集软件里打开写入 DATE-OBS（UTC），并确认电脑时钟已同步。" }));
    for (const c of report.timeChecks) log(`时间：${c.msg}`);
    stageDone("align");

    // ---------- 叠加 ----------
    const nc = isColor ? 3 : 1;
    const local = opts.normalize === "local";
    // 动态孤立坏点修正：没有主暗场时 8σ；有主暗场（坏点表已覆盖大部分热像素）时只修 15σ 以上的孤立尖峰
    // （未抖动拍摄时不在坏点表里的热像素落在天空同一位置，叠加剔除去不掉）。8σ 在有暗场时实测会略增背景噪声
    const hasDark = report.calibration.masters.darks.some((d) => d.role === "dark");
    const dynCosmetic = opts.cosmetic !== false;
    const dynK = opts.cosmeticSigma ?? 8;
    const frameArgs = frames.map((f) => {
      let bg = f.a.bg;
      if (!local) bg = bg.map((g, c) => ({ gw: 1, gh: 1, w: g.w, h: g.h, grid: Float32Array.of(f.a.level[c]) }));
      return { item: f.item, info: f.info, T: f.T, scale: f.scale, weight: f.weight, weightC: f.weightC, sigma: dynCosmetic ? f.sigma : 0, dynK, bg, cal: setOf.get(f.a.i) ?? 0 };
    });
    const floorSigma = [];
    for (let c = 0; c < nc; c++) floorSigma.push(0.5 * median(frames.map((f) => f.scale * f.a.sigma[c])));
    // 叠加 frames 的一个子集（下标），返回 { planes, cov, rejected, fixed }
    const stackSet = async (sel, p0, p1, label) => {
      const fa = sel.map((k) => frameArgs[k]), N = fa.length;
      const rowsB = Math.max(8, Math.min(256, Math.floor((opts.bandMB * 1e6) / (N * nc * W * 4))));
      const bands = bandsFor(H, rowsB);
      const planes = Array.from({ length: nc }, () => new Float32Array(W * H));
      const cov = new Float32Array(W * H);
      let rejected = 0, fixed = 0, doneB = 0;
      // 每个行带任务的内存：N 帧 × 通道 × 行 × 宽（样本）+ 每帧源区域的去拜耳临时数组；按预算限制同时进行的任务数
      const taskMB = (N * nc * rowsB * W * 4 + 10 * (rowsB + 40) * W * 4) / 1e6;
      const conc = Math.max(1, Math.floor(memoryBudgetMB(opts) * 0.6 / taskMB));
      await runLimited(bands.map(([y0, y1]) => async () => {
        const r = await pool.run("stackBand", { y0, y1, frames: fa, kl: opts.sigmaLow, kh: opts.sigmaHigh, floorSigma, reject: opts.reject && N >= 3 });
        for (let c = 0; c < nc; c++) planes[c].set(r.planes[c], y0 * W);
        cov.set(r.cov, y0 * W);
        rejected += r.rejected; fixed += r.fixed;
        progress(p0 + (p1 - p0) * (++doneB / bands.length), `${label} ${Math.round(100 * doneB / bands.length)}%`, "stack");
      }), conc);
      check();
      // 加回背景（各帧背景网格按权重平均，粗网格上计算，双线性插值）
      const step = 16, gw = Math.ceil(W / step) + 1, gh = Math.ceil(H / step) + 1;
      const sh = fc ? 2 : 1, so = fc ? 0.5 : 0;
      for (let c = 0; c < nc; c++) {
        const g = new Float64Array(gw * gh);
        for (let gy = 0; gy < gh; gy++) for (let gx = 0; gx < gw; gx++) {
          const x = Math.min(W - 1, gx * step), y = Math.min(H - 1, gy * step);
          let s = 0, ws = 0;
          for (const k of sel) {
            const f = frames[k], T = f.T;
            const u = T.a * x + T.b * y + T.c, v = T.d * x + T.e * y + T.f;
            if (u < 0 || v < 0 || u > W - 1 || v > H - 1) continue;
            const wk = f.weightC ? f.weightC[c] : f.weight;
            s += wk * f.scale * sampleGrid(frameArgs[k].bg[c], (u - so) / sh, (v - so) / sh);
            ws += wk;
          }
          g[gy * gw + gx] = ws ? s / ws : 0;
        }
        const P = planes[c];
        for (let y = 0; y < H; y++) {
          const fy = y / step, y0 = Math.floor(fy), ay = fy - y0;
          for (let x = 0; x < W; x++) {
            const fx = x / step, x0 = Math.floor(fx), ax = fx - x0, i = y0 * gw + x0;
            P[y * W + x] += (g[i] * (1 - ax) + g[i + 1] * ax) * (1 - ay) + (g[i + gw] * (1 - ax) + g[i + gw + 1] * ax) * ay;
          }
        }
      }
      return { planes, cov, rejected, fixed };
    };
    const allSel = frames.map((_, k) => k);
    const st0 = await stackSet(allSel, 0.42, 0.8, "叠加");
    let planes = st0.planes;
    const cov = st0.cov;
    const N = frames.length;
    report.rejectedPct = +(100 * st0.rejected / (N * W * H * nc)).toFixed(3);
    log(`叠加完成：${N} 张，离群剔除 ${report.rejectedPct}% 的样本，修正坏点 ${st0.fixed} 个${dynCosmetic ? "（含动态孤立坏点检测）" : ""}`);
    if (dynCosmetic) history.push(`Cosmetic: dynamic isolated hot/cold pixels > ${dynK} sigma`);
    history.push(`Stacking: ${N} frames, ${local ? "local" : opts.normalize} normalization (flux-ratio scale), ${opts.weighting === "none" ? "equal" : "inverse-variance"} weighting, ${opts.reject ? `weighted sigma clipping (median/MAD then mean/std; low ${opts.sigmaLow}, high ${opts.sigmaHigh})` : "no rejection"}; rejected ${report.rejectedPct}% samples`);
    history.push(`Demosaic: noise-adaptive (gradient-weighted colour-difference on structure, separable B-spline in flat sky), full resolution; resampling: ${ctx.interp === "cubic" ? "Catmull-Rom" : "Lanczos-3"} with low clamp`);
    stageDone("stack");

    // ---------- 裁边 ----------
    let box = { x0: 0, y0: 0, x1: W, y1: H };
    if (opts.crop !== false) box = cropBox(cov, W, H, 0.85);
    const w = box.x1 - box.x0, h = box.y1 - box.y0;
    if (w < 32 || h < 32) fail("各帧重叠区域太小，无法出片。可能混入了不同天区的照片。");
    let linear = planes.map((p) => cropPlane(p, W, box));
    planes = null; st0.planes = null;
    if (box.x0 || box.y0 || box.x1 !== W || box.y1 !== H) log(`自动裁边：保留 ${w}×${h}（去掉覆盖不足的边缘）`);
    history.push(`Crop: x ${box.x0}..${box.x1}, y ${box.y0}..${box.y1} (coverage >= 85%)`);
    stagePreview(onStage, "stack", "叠加完成", linear, w, h);

    // ---------- 元数据：时间、WCS、质量标记 ----------
    const object = String(refItem && lightInfos[ref.i].hdr.OBJECT || "");
    const filter = String(hdr0.FILTER || "");
    const timesOf = (sel) => {
      const ts = sel.map((k) => frames[k].rec.time).filter((t) => t && t.mid);
      if (!ts.length) return null;
      const st = ts.map((t) => Date.parse(t.start)), en = ts.map((t) => Date.parse(t.end)), md = ts.map((t) => Date.parse(t.mid));
      // 加权中点（与叠加权重一致）
      let sw = 0, sm = 0;
      sel.forEach((k) => { const t = frames[k].rec.time; if (t && t.mid) { sw += frames[k].weight; sm += frames[k].weight * Date.parse(t.mid); } });
      const iso = (ms) => new Date(Math.round(ms)).toISOString();
      return { start: iso(Math.min(...st)), end: iso(Math.max(...en)), mid: iso((Math.min(...md) + Math.max(...md)) / 2), weightedMid: iso(sm / sw), n: ts.length };
    };
    const geom = { box, W, H, flip: displayFlip, topDownOut: true };
    const wcsInfo = buildWCS(lightInfos[ref.i].hdr, geom);
    const baseHeader = (sel, extra = {}) => {
      const tt = timesOf(sel);
      const hdr = {
        OBJECT: object || undefined, CREATOR: "0hao-app " + KERNEL_VERSION, NCOMBINE: sel.length,
        EXPTIME: (+hdr0.EXPTIME || +hdr0.EXPOSURE || 0) || undefined,
        TOTEXP: sel.reduce((s, k) => s + (+frames[k].info.hdr.EXPTIME || +frames[k].info.hdr.EXPOSURE || 0), 0) || undefined,
        FILTER: filter || undefined, INSTRUME: hdr0.INSTRUME || undefined, TELESCOP: hdr0.TELESCOP || undefined,
        FOCALLEN: hdr0.FOCALLEN || undefined, XPIXSZ: hdr0.XPIXSZ || undefined, YPIXSZ: hdr0.YPIXSZ || undefined, GAIN: hdr0.GAIN ?? undefined, OFFSET: hdr0.OFFSET ?? undefined,
        "CCD-TEMP": hdr0["CCD-TEMP"] ?? undefined, SITELAT: hdr0.SITELAT ?? undefined, SITELONG: hdr0.SITELONG ?? undefined,
        TIMESYS: tt ? "UTC" : undefined,
        "DATE-OBS": tt ? tt.start : lightInfos[ref.i].hdr["DATE-OBS"] || undefined, "DATE-END": tt?.end, "DATE-AVG": tt?.weightedMid,
        "MJD-OBS": tt ? +isoToMjd(tt.start).toFixed(8) : undefined, "MJD-END": tt ? +isoToMjd(tt.end).toFixed(8) : undefined, "MJD-AVG": tt ? +isoToMjd(tt.weightedMid).toFixed(8) : undefined,
        BUNIT: "ADU", ...wcsInfo.cards,
        CROPX0: box.x0, CROPY0: box.y0, REFFRAME: refItem.name.slice(0, 60),
        ...extra,
      };
      return hdr;
    };
    const calSum = report.calibration.summary;
    const qualityCards = {
      QCSTATUS: calSum.error ? "CAL_ERROR" : calSum.warn || report.timeChecks.some((c) => c.severity === "warn") ? "WARN" : "OK",
      NINPUT: lights.length, NREJECT: report.rejected, REJPCT: report.rejectedPct,
      FWHMMED: +median(frames.map((f) => f.a.fwhm)).toFixed(3), ALIGNRMS: +median(frames.map((f) => f.m.rms)).toFixed(4),
      CALBIAS: !!report.calibration.masters.bias, CALDARK: report.calibration.masters.darks.some((d) => d.role === "dark"), CALFLAT: !!report.calibration.masters.flat,
      CALNERR: calSum.error, CALNWARN: calSum.warn,
    };
    report.astrometry = wcsInfo.report;
    if (wcsInfo.report.source === "header") history.push(`WCS: from reference frame header (${wcsInfo.report.ctype}), transformed for crop${displayFlip ? "" : " and FITS bottom-up row order"}`);
    else if (wcsInfo.report.hint) history.push(`WCS: none in input; plate-solve hint RA ${wcsInfo.report.hint.ra?.toFixed(4)} Dec ${wcsInfo.report.hint.dec?.toFixed(4)} scale ${wcsInfo.report.hint.scale?.toFixed(3)} arcsec/px`);

    // ---------- 可选：按时间分段叠加 ----------
    report.segments = [];
    const segs = planSegments(frames, opts.segments);
    if (segs.length) {
      log(`分段叠加：${segs.length} 段`);
      for (let si = 0; si < segs.length; si++) {
        check();
        const sel = segs[si];
        const r = await stackSet(sel, 0.8 + 0.05 * si / segs.length, 0.8 + 0.05 * (si + 1) / segs.length, `分段 ${si + 1}/${segs.length}`);
        let lin = r.planes.map((p) => cropPlane(p, W, box));
        if (displayFlip) lin = lin.map((p) => flipPlane(p, w, h));
        const tt = timesOf(sel);
        const meta = { index: si, n: sel.length, frames: sel.map((k) => frames[k].item.name), start: tt?.start ?? null, mid: tt?.mid ?? null, weightedMid: tt?.weightedMid ?? null, end: tt?.end ?? null, mjdMid: tt ? +isoToMjd(tt.weightedMid).toFixed(8) : null };
        report.segments.push(meta);
        const hdr = baseHeader(sel, { ...qualityCards, NCOMBINE: sel.length, SEGMENT: si, NSEGMENT: segs.length });
        lin.meta = { topDown: true, header: hdr, history: [...history, `Segment ${si + 1}/${segs.length}: ${sel.length} frames, ${meta.start} .. ${meta.end}`] };
        if (typeof opts.onSegment === "function") await opts.onSegment({ ...meta, w, h, linear: lin });
        else (segOut ||= []).push({ ...meta, w, h, linear: lin });
      }
    }

    // ---------- 可选：输出逐帧 L1 帧 ----------
    if (opts.exportFrames && typeof opts.onFrame === "function") {
      const kind = opts.exportFrames === "calibrated" ? "calibrated" : "registered";
      log(`输出逐帧${kind === "calibrated" ? "校准" : "校准 + 配准"}帧：${frames.length} 张`);
      for (let k = 0; k < frames.length; k++) {
        check();
        const f = frames[k], t = f.rec.time || null;
        const fh = { OBJECT: object || undefined, CREATOR: "0hao-app " + KERNEL_VERSION, FILTER: filter || undefined, EXPTIME: +f.info.hdr.EXPTIME || +f.info.hdr.EXPOSURE || undefined,
          TIMESYS: t?.mid ? "UTC" : undefined, "DATE-OBS": t?.start || f.info.hdr["DATE-OBS"] || undefined, "DATE-END": t?.end, "DATE-AVG": t?.mid, "MJD-AVG": t?.mjdMid ?? undefined,
          INSTRUME: hdr0.INSTRUME || undefined, GAIN: f.info.hdr.GAIN ?? undefined, "CCD-TEMP": f.info.hdr["CCD-TEMP"] ?? undefined, BUNIT: "ADU",
          ORIGFILE: f.item.name.slice(0, 60), REFFRAME: refItem.name.slice(0, 60), FWHM: f.rec.fwhm ?? undefined, TRANSP: f.rec.transparency ?? undefined, WEIGHT: f.rec.weight, ALIGNRMS: f.rec.rms };
        let out;
        if (kind === "calibrated") {
          const r = await pool.run("calibratedFrame", { item: f.item, info: f.info, cal: frameArgs[k].cal, cosmetic: opts.exportCosmetic !== false });
          const T = f.T;
          Object.assign(fh, { TA: T.a, TB: T.b, TC: T.c, TD: T.d, TE: T.e, TF: T.f, BAYERPAT: pattern || undefined, XBAYROFF: fc ? ox : undefined, YBAYROFF: fc ? oy : undefined, ROWORDER: hdr0.ROWORDER || undefined });
          for (const k2 of WCS_KEYS) if (f.info.hdr[k2] !== undefined) fh[k2] = f.info.hdr[k2];
          const planesF = [r.data];
          planesF.meta = { header: fh, history: [`Calibrated: ${report.calibration.plan[frameArgs[k].cal]?.how || "none"}${ctx.flat ? ", flat-fielded" : ""}${opts.exportCosmetic !== false ? ", cosmetic" : ""}`, "Transform TA..TF maps reference-frame pixel (x,y, 0-based, file row order) to this frame: u=TA*x+TB*y+TC, v=TD*x+TE*y+TF"] };
          out = { index: k, name: f.item.name, kind, w: W, h: H, planes: planesF, time: t, T: roundT(f.T), quality: qualityOf(f) };
        } else {
          const r = await stackSet([k], 0.85, 0.85, `输出第 ${k + 1} 帧`);
          let lin = r.planes.map((p) => cropPlane(p, W, box));
          if (displayFlip) lin = lin.map((p) => flipPlane(p, w, h));
          lin.meta = { topDown: true, header: { ...fh, ...wcsInfo.cards, CROPX0: box.x0, CROPY0: box.y0 }, history: [...history.slice(0, 3), `Registered to ${refItem.name} (calibrated, demosaiced, background-normalized and flux-scaled x${f.scale.toFixed(4)})`] };
          out = { index: k, name: f.item.name, kind, w, h, planes: lin, time: t, T: roundT(f.T), quality: qualityOf(f) };
        }
        await opts.onFrame(out);
        progress(0.85 + 0.03 * (k + 1) / frames.length, `输出逐帧 ${k + 1}/${frames.length}`, "stack");
      }
      history.push(`Exported ${frames.length} ${kind} L1 frames`);
    }

    // ---------- 处理前预览 ----------
    let previewRaw = null;
    if (opts.previewRaw) {
      try { previewRaw = await pool.run("previewFrame", { item: refItem, info: lightInfos[ref.i], box }); } catch (e) { if (e.name === "AbortError") throw e; }
    }
    // 后期不再需要子线程：先释放它们的内存（校准帧副本、行带缓冲），降低峰值
    pool.close();
    stageDone("crop");
    check();

    // ---------- 预览（自动拉伸） ----------
    const nStackHistory = history.length;
    linear.meta = { starColor: fc || nPlanes === 3 ? ref.starColor : null };
    const post = await renderLinear(linear, w, h, opts, { filter, log, progress, check, onStage, stageDone, history });
    const palette = post.palette;
    let rgba = post.rgba;
    if (displayFlip) { rgba = flipRGBA(rgba, w, h); if (previewRaw) previewRaw.rgba = flipRGBA(previewRaw.rgba, w, h); }
    const fin = thumbnail(rgba, w, h, 640);
    onStage({ name: "final", label: "完成", preview: fin });

    // 线性数据：显示顺序（第一行在上）；writeFITS 会按 FITS 惯例翻转存储并写 ROWORDER
    if (displayFlip) linear = linear.map((p) => flipPlane(p, w, h));
    const header = baseHeader(allSel, qualityCards);
    linear.meta = { ...linear.meta, topDown: true, header, history: history.slice(0, nStackHistory) };
    timings.total = (Date.now() - T0) / 1000;
    report.timings = timings;
    report.crop = box;
    report.palette = palette;
    report.time = timesOf(allSel);
    report.quality = qualityCards;
    progress(1, "完成", "finish");
    log(`总用时 ${timings.total.toFixed(1)} 秒`);
    return {
      w, h, rgba, linear, report, refName: refItem.name, object,
      history, timings, previewRaw, crop: box, kernel: KERNEL_VERSION, filter, nStackHistory,
      segments: segOut || undefined,
    };
  } finally {
    pool.close();
  }
}


// 后期：线性数据 → 成片。linear 不会被修改。可单独调用（改参数重新出片无需重新叠加）。
export async function renderLinear(linear, w, h, opts = {}, env = {}) {
  opts = { ...DEFAULTS, ...opts };
  if (opts.denoise === true) opts.denoise = 1;
  const { filter = "", log = () => {}, progress = () => {}, check = () => {}, onStage = () => {}, stageDone = () => {}, history = [] } = env;
  const nc = linear.length;
  
  const work = linear.map((p) => Float32Array.from(p));
  const hdrFilter = filter;
  let palette = opts.palette;
  if (palette === "auto") palette = nc === 3 && DUALBAND.test(hdrFilter) ? "hoo" : "rgb";
  let skyBoxes = null;
  if (opts.gradient !== false) {
    progress(0.86, "去除背景梯度", "finish");
    const r = removeBackground(work, w, h, { degree: opts.gradientDegree });
    if (r.removed) skyBoxes = r.skyBoxes;
    if (r.removed) { log(`去背景：用 ${r.skyTiles}/${r.totalTiles} 个天空格子拟合 ${opts.gradientDegree} 阶曲面（避开星云）`); history.push(`Background: robust polynomial degree ${opts.gradientDegree}, ${r.skyTiles}/${r.totalTiles} sky tiles (luminance-selected, shared across channels)`); }
    stagePreview(onStage, "background", "去背景", work, w, h);
  }
  check();
  stageDone("background");
  if (nc === 3 && opts.color !== false) {
    progress(0.88, "色彩校准", "finish");
    // 背景中性化参考：整幅较暗的一半区域（星云铺满的视场里，按弱信号区中性化，背景才不偏色；亮星云仍保留颜色）
    const cc = colorCalibrate(work, w, h, { skyBoxes: darkBoxes(work, w, h, opts.neutralFrac ?? 0.5, 128), starColor: opts.starColor || linear.meta?.starColor });
    log(`色彩校准：背景中性化 + 星点白平衡（R×${cc.k[0].toFixed(3)}，B×${cc.k[2].toFixed(3)}）`);
    history.push(`Color: background neutralization; star-based white balance (${cc.source}), gains R ${cc.k[0].toFixed(4)} G 1 B ${cc.k[2].toFixed(4)}`);
    if (palette === "hoo") {
      const sg = work.map((p) => finestNoise(p, w, h));
      const r = synthHOO(work, sg, opts.oiiiBoost ?? "auto", opts.haInGreen ?? 0.3);
      log(`检测到双窄带滤镜（${hdrFilter}）：合成 HOO 配色（Ha→红，OIII→青）`);
      history.push(`Palette: HOO from dual-band (OIII = ${r.wG.toFixed(3)} G + ${r.wB.toFixed(3)} B, x${r.boost.toFixed(3)})`);
    } else {
      const amt = opts.scnr === "auto" ? 0.8 : +opts.scnr || 0;
      if (amt > 0) { scnr(work, amt); history.push(`SCNR average-neutral green removal, amount ${amt}`); }
    }
    stagePreview(onStage, "color", "色彩校准", work, w, h);
  }
  check();
  stageDone("color");
  if (opts.denoise) {
    progress(0.9, "降噪", "finish");
    const sg = work.map((p) => finestNoise(p, w, h));
    if (nc === 3) denoiseRGB(work, w, h, sg, { amount: +opts.denoise });
    else waveletDenoise(work[0], w, h, sg[0], [3.0, 2.2, 1.6, 1.0, 0.6].map((v) => v * opts.denoise));
    log("降噪：多尺度小波（亮度适度、色度加强），保护星点与细节");
    history.push(`Denoise: starlet (B3 a trous) neighbourhood shrinkage, luminance + chrominance, amount ${opts.denoise}`);
    stagePreview(onStage, "denoise", "降噪", work, w, h);
  }
  check();
  stageDone("denoise");
  progress(0.96, "拉伸出片", "finish");
  // 天空水平与噪声：天空格子（去背景后≈0）+ 最细尺度噪声
  const Lw = nc === 3 ? lum(work) : work[0];
  // 拉伸的"天空"取最暗 10% 区域的水平，噪声直接在这些区域里量（降噪后的真实残余噪声）
  const dark = darkBoxes([Lw], w, h);
  const sky = skyLevels([Lw], w, dark)[0];
  const noise = boxNoise(Lw, w, dark);
  const st = stretchRGB(work, w, h, { sky, noise, targetBg: opts.targetBg, targetMedian: opts.targetMedian, saturation: opts.saturation * 1.2, blackSigma: opts.blackSigma, linkMix: opts.linkMix });
  history.push(`Stretch: arcsinh on luminance (sky -> ${opts.targetBg}, black ${opts.blackSigma} sigma below sky, beta ${st.params.beta.toFixed(1)}), colour mix ${opts.linkMix}, saturation ${opts.saturation}`);
  stageDone("stretch");
  return { rgba: st.rgba, palette, stretch: st };
}

function stagePreview(onStage, name, label, ps, w, h) {
  try {
    const f = Math.max(1, Math.ceil(w / 640)), tw = Math.floor(w / f), th = Math.floor(h / f);
    const small = ps.map((p) => {
      const o = new Float32Array(tw * th);
      for (let y = 0; y < th; y++) for (let x = 0; x < tw; x++) {
        let s = 0;
        for (let dy = 0; dy < f; dy++) for (let dx = 0; dx < f; dx++) s += p[(y * f + dy) * w + x * f + dx];
        o[y * tw + x] = s / (f * f);
      }
      return o;
    });
    onStage({ name, label, preview: { w: tw, h: th, rgba: quickStretch(small, tw, th, true) } });
  } catch { /* 预览失败不影响主流程 */ }
}

// 整幅最暗的若干 64px 格子（按亮度中位数），返回 [x0,x1,y0,y1] 列表
function darkBoxes(planes, w, h, frac = 0.1, tile = 64) {
  const L = planes.length === 3 ? lum(planes) : planes[0];
  const cells = [];
  for (let y0 = 0; y0 + tile <= h; y0 += tile) for (let x0 = 0; x0 + tile <= w; x0 += tile) {
    const v = [];
    for (let y = y0; y < y0 + tile; y += 4) for (let x = x0; x < x0 + tile; x += 4) v.push(L[y * w + x]);
    const a = Float64Array.from(v);
    cells.push({ m: select(a, a.length >> 1), r: [x0, x0 + tile, y0, y0 + tile] });
  }
  cells.sort((p, q) => p.m - q.m || p.r[2] - q.r[2] || p.r[0] - q.r[0]);
  return cells.slice(0, Math.max(4, Math.round(cells.length * frac))).map((c) => c.r);
}

// 若干格子内的像素噪声（相邻差分 MAD/√2）
function boxNoise(p, w, boxes) {
  const d = [];
  for (const [x0, x1, y0, y1] of boxes) for (let y = y0; y < y1; y += 2) for (let x = x0; x < x1 - 1; x += 2) d.push(p[y * w + x] - p[y * w + x + 1]);
  const a = Float64Array.from(d);
  const m = select(a, a.length >> 1);
  for (let i = 0; i < a.length; i++) a[i] = Math.abs(a[i] - m);
  return (1.4826 * select(a, a.length >> 1)) / Math.SQRT2;
}

// 最细小波层的 MAD 估计高斯噪声（对大尺度结构不敏感）
function finestNoise(p, w, h) {
  const vals = [];
  const step = Math.max(1, Math.floor((w * h) / 300000));
  for (let i = step; i < w * h - w - 1; i += step) {
    const x = i % w;
    if (x < 1 || x >= w - 1 || i < w) continue;
    // 拉普拉斯型高通：中心 - 4 邻平均，噪声放大系数 sqrt(1+4/16)=1.118
    vals.push(p[i] - 0.25 * (p[i - 1] + p[i + 1] + p[i - w] + p[i + w]));
  }
  const a = Float64Array.from(vals);
  const m = select(a, a.length >> 1);
  for (let i = 0; i < a.length; i++) a[i] = Math.abs(a[i] - m);
  return (1.4826 * select(a, a.length >> 1)) / 1.118;
}

function flipRGBA(rgba, w, h) {
  const out = new Uint8ClampedArray(rgba.length), rw = w * 4;
  for (let y = 0; y < h; y++) out.set(rgba.subarray((h - 1 - y) * rw, (h - y) * rw), y * rw);
  return out;
}
function flipPlane(p, w, h) {
  const out = new Float32Array(p.length);
  for (let y = 0; y < h; y++) out.set(p.subarray((h - 1 - y) * w, (h - y) * w), y * w);
  return out;
}

export { UserError };
