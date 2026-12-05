// 校准规划与校准帧体检（纯函数，无 I/O）：
//  - frameMeta(hdr)：从 FITS 头取曝光、温度、增益、偏置、滤镜、拜耳、行序、合并、时间
//  - groupDarks / planCalibration：按曝光/增益/温度匹配暗场，曝光不一致时用 (暗场−偏置) 按曝光比例换算
//  - healthChecks：校准帧是否与亮场匹配、平场曝光、偏置异常、帧数、尺寸/拜耳/行序一致性
// 体检结果：{ code, severity: "info"|"warn"|"error", msg（中文人话）, advice（建议）, frames?（相关文件） }

const num = (v) => (v === undefined || v === null || v === "" || !Number.isFinite(+v) ? null : +v);
const str = (v) => (v === undefined || v === null ? "" : String(v).trim());

// ---------- 头信息 ----------
export function frameMeta(hdr = {}, name = "") {
  const exp = num(hdr.EXPTIME) ?? num(hdr.EXPOSURE) ?? num(hdr.EXP_TIME) ?? num(hdr.EXPOSE) ?? nameExposure(name);
  const temp = num(hdr["CCD-TEMP"]) ?? num(hdr.CCDTEMP) ?? num(hdr.CCD_TEMP) ?? num(hdr.TEMPERAT) ?? num(hdr["SET-TEMP"]) ?? nameTemp(name);
  const gain = num(hdr.GAIN) ?? num(hdr.ISOSPEED) ?? num(hdr.ISO);
  const offset = num(hdr.OFFSET) ?? num(hdr.BLKLEVEL) ?? num(hdr.PEDESTAL);
  const pat = str(hdr.BAYERPAT || hdr.COLORTYP).toUpperCase();
  const r6 = (v) => (v === null ? null : +v.toPrecision(6));
  return {
    exp: r6(exp), temp: temp === null ? null : Math.round(temp * 100) / 100, gain, offset,
    filter: str(hdr.FILTER || hdr.FILTNAME || hdr.FILTER1),
    bayer: /^[RGB]{4}$/.test(pat) ? pat : "",
    xoff: (num(hdr.XBAYROFF) ?? 0) & 1, yoff: (num(hdr.YBAYROFF) ?? 0) & 1,
    rowOrder: str(hdr.ROWORDER).toUpperCase() || "",
    binx: num(hdr.XBINNING) ?? num(hdr.CCDXBIN) ?? 1, biny: num(hdr.YBINNING) ?? num(hdr.CCDYBIN) ?? 1,
    instrument: str(hdr.INSTRUME), date: str(hdr["DATE-OBS"]),
  };
}
function nameExposure(name) {
  const m = /(?:^|[_\s-])(\d+(?:\.\d+)?)\s*(ms|s|sec)(?=[_\s.-]|$)/i.exec(name || "");
  if (!m) return null;
  return m[2].toLowerCase() === "ms" ? +m[1] / 1000 : +m[1];
}
function nameTemp(name) {
  const m = /(?:^|[_\s])(-?\d+(?:\.\d+)?)C(?=[_\s.]|$)/.exec(name || "");
  return m ? +m[1] : null;
}

// ---------- 时间（曝光中点 UTC） ----------
// 支持：DATE-OBS（ISO，或日期 + TIME-OBS/UT/UTC/UT-START）、MJD-OBS、JD/JD-OBS、EXPSTART/EXPEND（JD 或 MJD）、DATE-AVG/MJD-AVG（已是中点）、
// DATE-END。只有本地时间（DATE-LOC）时给出提示。返回 { start, mid, end, mjdMid, jdMid, exp, source, warn? }，时间为 ISO 字符串（UTC，毫秒）
const MJD0 = Date.UTC(1858, 10, 17); // MJD 0 的 Unix 毫秒
const mjdToMs = (mjd) => MJD0 + mjd * 86400000;
const msToMjd = (ms) => (ms - MJD0) / 86400000;
function parseISO(s) {
  s = str(s);
  if (!s) return null;
  // 2025-12-14T13:09:58.945525 / 2025-12-14 13:09:58 / 2025-12-14T13:09:58Z / 14/12/2025（旧式 DD/MM/YY 视为不可靠）
  let m = /^(\d{4})-(\d{1,2})-(\d{1,2})(?:[T\s](\d{1,2}):(\d{1,2})(?::(\d{1,2}(?:\.\d*)?))?)?\s*(Z|UTC|[+-]\d{2}:?\d{2})?$/i.exec(s);
  if (!m) return null;
  const sec = m[6] ? +m[6] : 0;
  let ms = Date.UTC(+m[1], +m[2] - 1, +m[3], m[4] ? +m[4] : 0, m[5] ? +m[5] : 0, Math.floor(sec)) + Math.round((sec - Math.floor(sec)) * 1000);
  let tz = 0;
  if (m[7] && /^[+-]/.test(m[7])) { const t = m[7].replace(":", ""); tz = (t[0] === "-" ? -1 : 1) * (+t.slice(1, 3) * 60 + +t.slice(3, 5)); ms -= tz * 60000; }
  return { ms, hasTime: !!m[4], tz: !!m[7] };
}
function parseTimeOfDay(s) {
  const m = /^(\d{1,2}):(\d{1,2})(?::(\d{1,2}(?:\.\d*)?))?$/.exec(str(s));
  if (!m) return null;
  return ((+m[1] * 60 + +m[2]) * 60 + (m[3] ? +m[3] : 0)) * 1000;
}
const jdOrMjd = (v) => (v > 2400000 ? mjdToMs(v - 2400000.5) : v > 10000 ? mjdToMs(v) : null);

export function frameTime(hdr = {}) {
  const exp = num(hdr.EXPTIME) ?? num(hdr.EXPOSURE) ?? null;
  const out = { exp, source: "", start: null, mid: null, end: null, mjdMid: null, jdMid: null };
  let startMs = null, midMs = null, endMs = null;
  const d = parseISO(hdr["DATE-OBS"] || hdr.DATE_OBS || hdr.DATEOBS);
  if (d && d.hasTime) { startMs = d.ms; out.source = "DATE-OBS"; }
  else if (d) {
    const t = parseTimeOfDay(hdr["TIME-OBS"] || hdr["UT-START"] || hdr.UT || hdr.UTC || hdr["UTC-OBS"] || hdr["TIME_OBS"]);
    if (t !== null) { startMs = d.ms + t; out.source = "DATE-OBS+TIME-OBS"; }
  }
  const avg = parseISO(hdr["DATE-AVG"]);
  if (avg && avg.hasTime) { midMs = avg.ms; if (!out.source) out.source = "DATE-AVG"; }
  if (midMs === null && num(hdr["MJD-AVG"]) !== null) { midMs = mjdToMs(+hdr["MJD-AVG"]); if (!out.source) out.source = "MJD-AVG"; }
  if (startMs === null && num(hdr["MJD-OBS"]) !== null) { startMs = mjdToMs(+hdr["MJD-OBS"]); out.source = "MJD-OBS"; }
  if (startMs === null) { const j = num(hdr["JD-OBS"]) ?? num(hdr.JD) ?? num(hdr.EXPSTART); if (j !== null) { const ms = jdOrMjd(j); if (ms !== null) { startMs = ms; out.source = hdr["JD-OBS"] !== undefined ? "JD-OBS" : hdr.JD !== undefined ? "JD" : "EXPSTART"; } } }
  const de = parseISO(hdr["DATE-END"]);
  if (de && de.hasTime) endMs = de.ms;
  else if (num(hdr.EXPEND) !== null) endMs = jdOrMjd(+hdr.EXPEND);
  if (startMs === null && midMs === null && endMs === null) {
    if (hdr["DATE-LOC"]) out.warn = "LOCAL_ONLY";
    else out.warn = "MISSING";
    return out;
  }
  const e = exp ?? (startMs !== null && endMs !== null ? (endMs - startMs) / 1000 : null);
  if (midMs === null) {
    if (startMs !== null && endMs !== null) midMs = (startMs + endMs) / 2;
    else if (startMs !== null) midMs = startMs + (e ?? 0) * 500;
    else midMs = endMs - (e ?? 0) * 500;
  }
  if (startMs === null) startMs = midMs - (e ?? 0) * 500;
  if (endMs === null) endMs = midMs + (e ?? 0) * 500;
  if (exp === null && e === null) out.warn = "NO_EXPTIME";
  if (d && d.hasTime && !d.tz && /local/i.test(str(hdr.TIMESYS))) out.warn = "LOCAL_TIMESYS";
  const iso = (ms) => new Date(Math.round(ms)).toISOString();
  Object.assign(out, { start: iso(startMs), mid: iso(midMs), end: iso(endMs), mjdMid: +msToMjd(midMs).toFixed(8), jdMid: +(msToMjd(midMs) + 2400000.5).toFixed(8), exp: e });
  return out;
}
export const isoToMjd = (iso) => msToMjd(Date.parse(iso));

// ---------- 暗场分组与匹配 ----------
// 按（曝光、增益、偏置）分组；温度只用于挑选与体检
export function groupBy(metas, keyOf) {
  const m = new Map();
  metas.forEach((x, i) => { const k = keyOf(x); if (!m.has(k)) m.set(k, []); m.get(k).push(i); });
  return [...m.values()];
}
const expKey = (e) => (e === null ? "?" : e >= 1 ? e.toFixed(1) : e.toPrecision(3));
export const darkKey = (m) => `${expKey(m.exp)}|${m.gain ?? "?"}|${m.offset ?? "?"}`;
const median = (a) => { const b = a.filter((v) => v !== null && Number.isFinite(v)).sort((p, q) => p - q); return b.length ? b[b.length >> 1] : null; };
export const medianOf = median;
const sameExp = (a, b) => (a === null && b === null) || (a !== null && b !== null && Math.abs(a - b) <= Math.max(0.02 * Math.max(a, b), 0.002));

// 为一组亮场（同曝光）挑选暗场组。darkGroups: [{ idx:[...], exp, temp, gain, offset }]
// 返回 { group, mode: "direct"|"scaled"|"nearest"|"none", ratio }
export function chooseDark(light, darkGroups, haveBias) {
  if (!darkGroups.length) return { group: null, mode: "none", ratio: 1 };
  const okGain = (g) => light.gain === null || g.gain === null || g.gain === light.gain;
  const okOff = (g) => light.offset === null || g.offset === null || g.offset === light.offset;
  let cands = darkGroups.filter((g) => okGain(g) && okOff(g));
  const gainMismatch = !cands.length;
  if (!cands.length) cands = darkGroups;
  const dT = (g) => (light.temp === null || g.temp === null ? 0 : Math.abs(g.temp - light.temp));
  const exact = cands.filter((g) => sameExp(g.exp, light.exp));
  if (exact.length) {
    const g = exact.reduce((a, b) => (dT(b) < dT(a) || (dT(b) === dT(a) && b.idx.length > a.idx.length) ? b : a));
    return { group: g, mode: "direct", ratio: 1, gainMismatch };
  }
  if (haveBias && light.exp !== null) {
    // 换算：热信号与曝光成正比。优先用不短于亮场的暗场（换算放大的是噪声），温度最近
    const withExp = cands.filter((g) => g.exp !== null && g.exp > 0);
    if (withExp.length) {
      const score = (g) => dT(g) * 10 + (g.exp >= light.exp ? 0 : 5) + Math.abs(Math.log(g.exp / light.exp));
      const g = withExp.reduce((a, b) => (score(b) < score(a) ? b : a));
      return { group: g, mode: "scaled", ratio: light.exp / g.exp, gainMismatch };
    }
  }
  // 无偏置：只能直接减曝光最接近的暗场
  const g = cands.reduce((a, b) => {
    const da = a.exp === null || light.exp === null ? 1e9 : Math.abs(a.exp - light.exp), db = b.exp === null || light.exp === null ? 1e9 : Math.abs(b.exp - light.exp);
    return db < da ? b : a;
  });
  return { group: g, mode: "nearest", ratio: 1, gainMismatch };
}

// 平场暗场：与平场曝光一致的暗场组（同增益），或 IMAGETYP 写明 flat dark 的帧
export function chooseFlatDark(flat, darkGroups) {
  if (flat.exp === null) return null;
  const c = darkGroups.filter((g) => g.exp !== null && sameExp(g.exp, flat.exp) && (flat.gain === null || g.gain === null || g.gain === flat.gain));
  return c.length ? c.reduce((a, b) => (b.idx.length > a.idx.length ? b : a)) : null;
}

// ---------- 体检 ----------
const C = (code, severity, msg, advice, extra) => ({ code, severity, msg, advice, ...(extra || {}) });
const fmtS = (e) => (e === null ? "未知" : e >= 1 ? `${+e.toFixed(2)}s` : `${+(e * 1000).toFixed(1)}ms`);
const fmtT = (t) => (t === null ? "未知" : `${+t.toFixed(1)}°C`);

// ctx: { lights:{metas, w,h}, darks:{metas, infos}, flats, biases, plan:{lightGroups:[{meta, dark:{mode,ratio,group}}], flatDark}, stats:{ flat:{ medianFrac, satFrac, snr }, bias:{ median, noise }, darkMaster:{ median }, lightBg }, full }
export function healthChecks(ctx) {
  const out = [];
  const { lights, darks, flats, biases, plan = {}, stats = {} } = ctx;
  const L = lights.metas, refL = lights.ref;
  // 帧数
  const nD = darks.metas.length, nF = flats.metas.length, nB = biases.metas.length;
  if (!nD) out.push(C("NO_DARK", "info", "没有暗场：热像素和暗电流只能靠坏点检测和叠加剔除来压。", "长曝光（>30 秒）或不制冷相机建议拍 15–30 张同温度、同曝光、同增益的暗场（盖上镜头盖）。"));
  if (!nF) out.push(C("NO_FLAT", "info", "没有平场：暗角和灰尘阴影不会被校正。", "拍完后不动对焦和相机角度，对着均匀亮面拍 20–30 张平场，亮度到满幅的 1/3–1/2。"));
  if (nD && nD < 5) out.push(C("FEW_DARKS", "warn", `暗场只有 ${nD} 张，主暗场本身噪声偏大，会把噪声带进每一张亮场。`, "建议至少 15 张，最好 20–30 张。"));
  else if (nD && nD < 10) out.push(C("FEW_DARKS", "info", `暗场 ${nD} 张，偏少。`, "建议 15–30 张，能明显降低校准引入的噪声。"));
  if (nF && nF < 5) out.push(C("FEW_FLATS", "warn", `平场只有 ${nF} 张，主平场噪声偏大。`, "建议至少 15–20 张。"));
  else if (nF && nF < 10) out.push(C("FEW_FLATS", "info", `平场 ${nF} 张，偏少。`, "建议 15–30 张。"));
  if (nB && nB < 10) out.push(C("FEW_BIASES", "info", `偏置场只有 ${nB} 张。`, "偏置场拍起来很快，建议 30–50 张。"));
  // 尺寸 / 合并 / 拜耳 / 行序
  for (const [label, grp] of [["暗场", darks], ["平场", flats], ["偏置场", biases]]) {
    if (!grp.metas.length) continue;
    const badSize = [], badBin = [], badBayer = [], badRow = [];
    grp.metas.forEach((m, i) => {
      const inf = grp.infos[i];
      if (inf && !inf.error && (inf.w !== lights.w || inf.h !== lights.h)) badSize.push(grp.names[i]);
      if ((m.binx !== refL.binx || m.biny !== refL.biny) && !(inf && (inf.w !== lights.w || inf.h !== lights.h))) badBin.push(grp.names[i]);
      if (m.bayer && refL.bayer && (m.bayer !== refL.bayer || m.xoff !== refL.xoff || m.yoff !== refL.yoff)) badBayer.push(grp.names[i]);
      if ((m.rowOrder || "TOP-DOWN") !== (refL.rowOrder || "TOP-DOWN") && m.rowOrder && refL.rowOrder) badRow.push(grp.names[i]);
    });
    if (badSize.length) out.push(C("SIZE_MISMATCH", "error", `${badSize.length} 张${label}的尺寸与亮场（${lights.w}×${lights.h}）不同，已忽略。`, "校准帧必须与亮场同一台相机、同样的合并（bin）和画幅（ROI）拍摄。", { frames: badSize.slice(0, 20) }));
    if (badBin.length) out.push(C("BINNING_MISMATCH", "error", `${badBin.length} 张${label}的合并（bin）设置与亮场不同。`, "请用与亮场相同的 bin 重新拍摄校准帧。", { frames: badBin.slice(0, 20) }));
    if (badBayer.length) out.push(C("BAYER_MISMATCH", "warn", `${badBayer.length} 张${label}头里的拜耳排列与亮场不同（可能经过裁切或翻转）。已按像素位置直接校准。`, "如果成片出现格纹或颜色异常，请确认校准帧和亮场来自同一软件、未经裁切/翻转。", { frames: badBayer.slice(0, 20) }));
    if (badRow.length) out.push(C("ROWORDER_MISMATCH", "warn", `${badRow.length} 张${label}的行序（ROWORDER）与亮场相反，已自动上下翻转后再用。`, "混用不同采集软件拍的校准帧时常见；结果已处理，无需操作。", { frames: badRow.slice(0, 20) }));
  }
  // 暗场匹配
  for (const lg of plan.lightGroups || []) {
    const lm = lg.meta, d = lg.dark;
    if (!d || !d.group) continue;
    const g = d.group;
    if (d.mode === "scaled") out.push(C("DARK_EXPTIME_SCALED", "info", `暗场曝光 ${fmtS(g.exp)} 与亮场 ${fmtS(lm.exp)} 不同，已用（暗场 − 偏置）× ${d.ratio.toFixed(3)} 换算暗电流。`, "换算对热像素和放大器辉光不完全准确；最好拍与亮场同曝光的暗场。"));
    if (d.mode === "nearest") out.push(C("DARK_EXPTIME_MISMATCH", "warn", `暗场曝光 ${fmtS(g.exp)} 与亮场 ${fmtS(lm.exp)} 不同，又没有偏置场无法换算，只能直接减去，暗电流会${(g.exp ?? 0) > (lm.exp ?? 0) ? "减多（背景偏暗、可能出现黑点）" : "减不干净（热像素残留）"}。`, "补拍同曝光的暗场，或补拍 30 张以上偏置场（最短曝光、盖上镜头盖）以便按曝光换算。"));
    if (lm.temp !== null && g.temp !== null) {
      const dt = Math.abs(lm.temp - g.temp);
      if (dt > 5) out.push(C("DARK_TEMP_MISMATCH", "warn", `暗场温度 ${fmtT(g.temp)} 与亮场 ${fmtT(lm.temp)} 相差 ${dt.toFixed(1)}°C，暗电流和热像素会对不上。`, "制冷相机请在同一设定温度下拍暗场；暗电流大约每升高 6°C 翻一倍。"));
      else if (dt > 2) out.push(C("DARK_TEMP_MISMATCH", "info", `暗场温度 ${fmtT(g.temp)} 与亮场 ${fmtT(lm.temp)} 相差 ${dt.toFixed(1)}°C。`, "影响不大；条件允许时尽量同温度拍摄。"));
    }
    if (d.gainMismatch) out.push(C("DARK_GAIN_MISMATCH", "error", `暗场的增益/偏置（gain ${g.gain ?? "?"}, offset ${g.offset ?? "?"}）与亮场（gain ${lm.gain ?? "?"}, offset ${lm.offset ?? "?"}）不同，减暗会出错。`, "请用与亮场完全相同的增益和偏置（offset）重新拍暗场。当前仍使用了这组暗场，结果可能偏暗或偏亮。"));
  }
  // 暗场里混有不同曝光（只说明，不算错）
  if (darks.metas.length) {
    const exps = [...new Set(darks.metas.map((m) => expKey(m.exp)))];
    if (exps.length > 1) out.push(C("DARK_MIXED_EXPTIME", "info", `暗场有 ${exps.length} 种曝光（${exps.map((e) => e + "s").join("、")}），已按曝光分组，亮场用匹配的那组${plan.flatDark ? "，平场用与平场同曝光的那组（平场暗场）" : ""}。`, "无需操作。"));
    const unused = plan.unusedDarks || 0;
    if (unused) out.push(C("DARK_UNUSED", "info", `${unused} 张暗场与亮场和平场的曝光都不匹配，没有用到。`, "确认是否拍错了曝光。"));
  }
  // 偏置
  if (nB) {
    const bm = biases.metas;
    const longB = bm.filter((m) => m.exp !== null && m.exp > 0.1).length;
    if (longB) out.push(C("BIAS_LONG_EXPOSURE", "warn", `${longB} 张偏置场的曝光超过 0.1 秒，可能其实是暗场。`, "偏置场应该用相机最短曝光拍摄。"));
    const bg = median(bm.map((m) => m.gain)), bo = median(bm.map((m) => m.offset));
    if (refL.gain !== null && bg !== null && bg !== refL.gain) out.push(C("BIAS_GAIN_MISMATCH", "warn", `偏置场增益 ${bg} 与亮场 ${refL.gain} 不同。`, "偏置电平随增益/offset 变化，请用相同设置重拍。"));
    if (refL.offset !== null && bo !== null && bo !== refL.offset) out.push(C("BIAS_OFFSET_MISMATCH", "error", `偏置场 offset ${bo} 与亮场 ${refL.offset} 不同，偏置电平对不上。`, "请用与亮场相同的 offset 重拍偏置场。"));
    const sb = stats.bias;
    if (sb && stats.darkMaster && sb.median > stats.darkMaster.median + 3 * Math.max(sb.noise, 1e-9) * 3) out.push(C("BIAS_ABOVE_DARK", "error", `主偏置电平（${sb.median.toFixed(1)}）明显高于主暗场（${stats.darkMaster.median.toFixed(1)}），不合常理。`, "检查偏置场是否用了不同的 offset 或其实不是偏置场。"));
    if (sb && stats.lightBg !== undefined && stats.lightBg !== null && sb.median > stats.lightBg) out.push(C("BIAS_ABOVE_LIGHT", "error", `主偏置电平（${sb.median.toFixed(1)}）高于亮场背景（${stats.lightBg.toFixed(1)}），减掉后会出现负值。`, "偏置场与亮场的 offset 设置不同，或文件分错了类，请检查。"));
    if (sb && sb.noiseRatio && sb.noiseRatio > 3) out.push(C("BIAS_NOISY", "warn", `偏置场单帧噪声是亮场读出噪声预期的 ${sb.noiseRatio.toFixed(1)} 倍，可能混入了漏光或其它帧。`, "盖严镜头盖、在暗处重拍偏置场。"));
  }
  // 平场
  if (nF) {
    const ff = [...new Set(flats.metas.map((m) => m.filter).filter(Boolean))];
    const lf = refL.filter;
    if (lf && ff.length && !ff.some((f) => f.toLowerCase() === lf.toLowerCase())) out.push(C("FLAT_FILTER_MISMATCH", "warn", `平场的滤镜（${ff.join("、")}）与亮场（${lf}）不同。`, "平场必须和亮场用同一块滤镜、同一对焦位置拍摄，否则灰尘和暗角对不上。"));
    else if (lf && ff.length > 1) out.push(C("FLAT_MIXED_FILTER", "info", `平场里有多种滤镜（${ff.join("、")}），只用了与亮场一致的（${lf}）。`, "无需操作。"));
    const sf = stats.flat;
    if (sf) {
      const pct = (sf.medianFrac * 100).toFixed(0);
      if (sf.satFrac > 0.01 || sf.medianFrac > 0.9) out.push(C("FLAT_OVEREXPOSED", "error", `平场过曝：中位亮度约为满幅的 ${pct}%，${(sf.satFrac * 100).toFixed(1)}% 的像素接近饱和。过曝区域无法校正暗角。`, "缩短平场曝光或调暗光源，让中位亮度在满幅的 30%–60%。"));
      else if (sf.medianFrac > 0.75) out.push(C("FLAT_BRIGHT", "warn", `平场偏亮：中位亮度约为满幅的 ${pct}%，部分传感器在这个亮度已经不线性。`, "建议把平场亮度降到满幅的 30%–60%。"));
      else if (sf.medianFrac < 0.05) out.push(C("FLAT_UNDEREXPOSED", "error", `平场欠曝：中位亮度只有满幅的 ${(sf.medianFrac * 100).toFixed(1)}%，信噪比太低，校正后反而会加噪声。`, "延长平场曝光或调亮光源，让中位亮度在满幅的 30%–60%。"));
      else if (sf.medianFrac < 0.15) out.push(C("FLAT_DIM", "warn", `平场偏暗：中位亮度约为满幅的 ${pct}%。`, "建议提高到满幅的 30%–60%。"));
      if (sf.vignette !== undefined && sf.vignette < 0.2) out.push(C("FLAT_STRANGE", "warn", "平场中心与边缘亮度差异异常大，可能拍到了有结构的光源或天空。", "请对着均匀光源（平场板/均匀白屏）拍摄。"));
    }
    if (!plan.flatDark && !nB) out.push(C("FLAT_NO_DARK", "info", "没有平场暗场或偏置场：平场的基底用暗场中位数近似（或未减），暗角校正可能有轻微偏差。", "补拍与平场同曝光的平场暗场（20 张左右），或拍偏置场。"));
  }
  // 校准帧日期跨度很大（只提示）
  return out;
}

export function summarizeChecks(checks) {
  const n = { error: 0, warn: 0, info: 0 };
  for (const c of checks) n[c.severity]++;
  return n;
}
