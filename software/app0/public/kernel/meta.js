// 元数据工具：天区坐标、视场、WCS 传递（裁边 + 行序）、分段规划、逐帧质量字段

// 头里的指向（度）：RA/DEC（度），或 OBJCTRA/OBJCTDEC（"HH MM SS" / "DD MM SS"），或 CRVAL1/2
export function headerRaDec(h = {}) {
  const num = (v) => (v === undefined || v === null || v === "" ? NaN : +v);
  let ra = num(h.RA), dec = num(h.DEC);
  if (!(Number.isFinite(ra) && Number.isFinite(dec))) {
    const sx = (s, hours) => {
      const p = String(s ?? "").trim().split(/[\s:hdms°'"]+/).filter(Boolean).map(Number);
      if (!p.length || p.some((x) => !Number.isFinite(x))) return NaN;
      const sign = /^\s*-/.test(String(s)) ? -1 : 1;
      const v = Math.abs(p[0]) + (p[1] || 0) / 60 + (p[2] || 0) / 3600;
      return sign * v * (hours ? 15 : 1);
    };
    ra = sx(h.OBJCTRA ?? h["OBJ-RA"], true); dec = sx(h.OBJCTDEC ?? h["OBJ-DEC"], false);
  }
  if (!(Number.isFinite(ra) && Number.isFinite(dec))) { ra = num(h.CRVAL1); dec = num(h.CRVAL2); }
  return Number.isFinite(ra) && Number.isFinite(dec) && Math.abs(dec) <= 90 ? { ra, dec } : null;
}
export function sepDeg(a, b) {
  const r = Math.PI / 180;
  const c = Math.sin(a.dec * r) * Math.sin(b.dec * r) + Math.cos(a.dec * r) * Math.cos(b.dec * r) * Math.cos((a.ra - b.ra) * r);
  return Math.acos(Math.max(-1, Math.min(1, c))) / r;
}
// 像素尺度（角秒/像素）：XPIXSZ（微米，已含合并）/ FOCALLEN（毫米）；或 WCS 的 CD/CDELT
export function pixelScale(h = {}) {
  const cd = Math.hypot(+h.CD1_1 || 0, +h.CD2_1 || 0) || Math.abs(+h.CDELT1 || 0);
  if (cd > 0) return cd * 3600;
  const px = +h.XPIXSZ || +h.PIXSIZE1 || 0, fl = +h.FOCALLEN || 0;
  return px > 0 && fl > 0 ? 206.265 * px / fl : null;
}
// 视场对角线（度）；未知时返回 2°（只用于"是不是同一天区"的粗判）
export function fieldOfView(h, W, H) {
  const s = pixelScale(h);
  return s ? (s * Math.hypot(W, H)) / 3600 : 2;
}
export const meanLevel = (a) => (a.level && a.level.length ? a.level.reduce((s, v) => s + v, 0) / a.level.length : 0);
export const roundT = (T) => ({ a: +T.a.toFixed(8), b: +T.b.toFixed(8), c: +T.c.toFixed(4), d: +T.d.toFixed(8), e: +T.e.toFixed(8), f: +T.f.toFixed(4) });

export const WCS_KEYS = ["CTYPE1", "CTYPE2", "CUNIT1", "CUNIT2", "CRVAL1", "CRVAL2", "CRPIX1", "CRPIX2", "CD1_1", "CD1_2", "CD2_1", "CD2_2",
  "CDELT1", "CDELT2", "PC1_1", "PC1_2", "PC2_1", "PC2_2", "CROTA1", "CROTA2", "LONPOLE", "LATPOLE", "EQUINOX", "RADESYS",
  "A_ORDER", "B_ORDER", "AP_ORDER", "BP_ORDER"];
const SIP_RE = /^(A|B|AP|BP)_(\d)_(\d)$/;

// 把参考帧的 WCS 传到输出：参考帧像素 (x,y)（0 起，文件行序）→ 输出像素。
// 输出 = 参考帧裁边 [x0,x1)×[y0,y1)，并且（文件行序为 TOP-DOWN 时）按 FITS 惯例上下翻转存储（与 writeFITS 的 topDown 一致）。
// 翻转后 v' = −v：CD/PC 的第二列变号，SIP 中 A_p_q 乘 (−1)^q，B_p_q 乘 −(−1)^q（AP/BP 同理）。
// 没有 WCS 时只写定位提示（RA/DEC/像素尺度），供后续解析。
export function buildWCS(h = {}, geom) {
  const { box, flip } = geom; // flip：输入为 BOTTOM-UP（显示时已翻转，输出时再翻回，净效果不翻）
  const has = h.CTYPE1 && h.CTYPE2 && h.CRVAL1 !== undefined && h.CRPIX1 !== undefined;
  const hcrop = box.y1 - box.y0;
  const cards = {}, rep = { source: "none" };
  const rd = headerRaDec(h), scale = pixelScale(h);
  if (has) {
    const yflip = !flip; // 输出存储相对输入文件行序是否上下翻转
    for (const k of WCS_KEYS) if (h[k] !== undefined) cards[k] = h[k];
    for (const k of Object.keys(h)) if (SIP_RE.test(k)) cards[k] = h[k];
    cards.CRPIX1 = +h.CRPIX1 - box.x0;
    const cy = +h.CRPIX2 - box.y0; // 裁边后（1 起）
    cards.CRPIX2 = yflip ? hcrop + 1 - cy : cy;
    if (yflip) {
      for (const k of ["CD1_2", "CD2_2", "PC1_2", "PC2_2"]) if (cards[k] !== undefined) cards[k] = -cards[k];
      if (cards.CD1_2 === undefined && cards.PC1_2 === undefined && cards.CDELT2 !== undefined) cards.CDELT2 = -cards.CDELT2;
      for (const k of Object.keys(cards)) {
        const m = SIP_RE.exec(k);
        if (!m) continue;
        const q = +m[3], sgn = q % 2 ? -1 : 1;
        cards[k] = (m[1] === "B" || m[1] === "BP" ? -sgn : sgn) * cards[k];
      }
    }
    cards.WCSAXES = 2;
    rep.source = "header";
    rep.ctype = `${h.CTYPE1}/${h.CTYPE2}`;
    rep.note = "WCS 来自参考帧头（采集软件的解析结果），已按裁边与行序换算；未在本程序内重新解析。";
  }
  if (rd) { cards.RA = +rd.ra.toFixed(6); cards.DEC = +rd.dec.toFixed(6); }
  if (scale) cards.PIXSCALE = +scale.toFixed(4);
  if (!has) {
    rep.hint = { ra: rd?.ra ?? null, dec: rd?.dec ?? null, scale: scale ?? null };
    rep.note = rd || scale ? "输入没有 WCS：已写出 RA/DEC 与像素尺度（PIXSCALE，角秒/像素），可用 ASTAP / astrometry.net / Siril 解析。" : "输入没有 WCS 也没有指向信息。";
  }
  return { cards, report: rep };
}

// 分段：opts.segments = { frames: N } 每 N 帧一段，或 { minutes: M } 按曝光中点每 M 分钟一段（按时间排序）
export function planSegments(frames, cfg) {
  if (!cfg) return [];
  const idx = frames.map((f, k) => ({ k, t: f.rec.time?.mid ? Date.parse(f.rec.time.mid) : NaN, name: f.item.name }));
  idx.sort((a, b) => (a.t === b.t || (isNaN(a.t) && isNaN(b.t)) ? a.name.localeCompare(b.name) : isNaN(a.t) ? 1 : isNaN(b.t) ? -1 : a.t - b.t));
  const segs = [];
  if (cfg.frames > 0) {
    const n = Math.max(1, cfg.frames | 0);
    for (let i = 0; i < idx.length; i += n) segs.push(idx.slice(i, i + n).map((o) => o.k));
  } else if (cfg.minutes > 0) {
    const span = cfg.minutes * 60000, timed = idx.filter((o) => !isNaN(o.t));
    if (!timed.length) return [];
    let cur = [], t0 = timed[0].t;
    for (const o of timed) {
      if (o.t - t0 >= span && cur.length) { segs.push(cur); cur = []; t0 = o.t; }
      cur.push(o.k);
    }
    if (cur.length) segs.push(cur);
  }
  const minN = cfg.minFrames ?? 1;
  return segs.filter((s) => s.length >= minN);
}

export function qualityOf(f) {
  const r = f.rec;
  return { ok: true, stars: r.stars, fwhm: r.fwhm, round: r.round, noise: r.noise, level: r.level, transparency: r.transparency, weight: r.weight, rms: r.rms };
}
