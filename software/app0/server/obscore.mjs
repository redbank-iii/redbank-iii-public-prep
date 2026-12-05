// FITS 头 → IVOA ObsCore 记录；ObsCore 记录 → VOTable。
// 字段名与单位照 ObsCore 1.1（s_* 度、t_* MJD、em_* 米），这样 PyVO / TOPCAT / astroquery 不用特殊适配。

const num = (v) => (v === undefined || v === null || v === "" || !Number.isFinite(+v) ? null : +v);

export function isoToMjd(iso) {
  const ms = Date.parse(iso);
  return Number.isFinite(ms) ? ms / 86400000 + 40587 : null;
}
export function mjdToIso(mjd) { return mjd == null ? null : new Date((mjd - 40587) * 86400000).toISOString(); }

// "06 30 32.79" / "06:30:32.79" / 97.63 → 度。isHours: 赤经按小时解析
export function parseAngle(v, isHours) {
  if (v === undefined || v === null || v === "") return null;
  if (typeof v === "number") return v;
  const s = String(v).trim();
  if (/^[+-]?\d+(\.\d+)?$/.test(s)) return +s;
  const m = s.match(/^([+-])?\s*(\d+)[\s:hd°]+(\d+)[\s:m']+(\d+(?:\.\d+)?)/i);
  if (!m) return null;
  const val = (+m[2] + +m[3] / 60 + +m[4] / 3600) * (isHours ? 15 : 1);
  return m[1] === "-" ? -val : val;
}

// 滤镜名 → 波长范围（米）。认不出来就按可见光宽带处理并标记 guessed。
const BANDS = [
  [/hao3|dual|duo|l-?e(xtreme|nhance)|alp-?t|tri-?band|quad/i, 495e-9, 660e-9],
  [/h-?a(lpha)?\b|hα|halpha/i, 653e-9, 660e-9],
  [/o-?iii|oiii|\bo3\b/i, 497e-9, 504e-9],
  [/s-?ii|sii|\bs2\b/i, 669e-9, 676e-9],
  [/^(sloan\s*g'?|g'|sdss\s*g)$/i, 400e-9, 550e-9],
  [/^(sloan\s*r'?|r'|sdss\s*r)$/i, 550e-9, 700e-9],
  [/^(sloan\s*i'?|i'|sdss\s*i)$/i, 690e-9, 820e-9],
  [/^(johnson\s*)?b$|^blue$/i, 390e-9, 500e-9],
  [/^g$|^green$/i, 490e-9, 580e-9],
  [/^(johnson\s*)?v$/i, 500e-9, 590e-9],
  [/^(johnson|cousins)?\s*r$|^red$|^rc$/i, 570e-9, 720e-9],
  [/^(johnson|cousins)?\s*i$|^ic$/i, 700e-9, 900e-9],
  [/^(l|lum|luminance|uv\/?ir|clear|cls|none)?$/i, 400e-9, 700e-9],
];
export function filterBand(filter) {
  const f = String(filter || "").trim();
  for (const [re, lo, hi] of BANDS) if (re.test(f)) return { em_min: lo, em_max: hi, guessed: false };
  return { em_min: 400e-9, em_max: 700e-9, guessed: true };
}

// 像素尺度（度/像素）
function pixScaleDeg(h) {
  const cd = Math.hypot(num(h.CD1_1) || 0, num(h.CD2_1) || 0) || Math.abs(num(h.CDELT1) || 0);
  if (cd) return cd;
  const px = num(h.XPIXSZ), fl = num(h.FOCALLEN);
  return px && fl ? (206.265 * px / fl) / 3600 : null;
}

// 用 FITS 头（及可选的内核质检报告）填 ObsCore 字段
export function obscoreFromHeader(h, report = null) {
  const scale = pixScaleDeg(h);
  const w = num(h.NAXIS1), hh = num(h.NAXIS2);
  let ra = num(h.CRVAL1), dec = num(h.CRVAL2), posSource = "wcs";
  const hasWcs = h.CTYPE1 && String(h.CTYPE1).startsWith("RA") && ra !== null && dec !== null;
  if (!hasWcs) {
    // 没有 WCS：退到望远镜指向（RA/DEC、OBJCTRA/OBJCTDEC）或内核的解析提示，并标明精度低
    const hint = report?.astrometry?.hint;
    ra = parseAngle(h.RA, false) ?? parseAngle(h.OBJCTRA, true) ?? num(hint?.ra);
    dec = parseAngle(h.DEC, false) ?? parseAngle(h.OBJCTDEC, false) ?? num(hint?.dec);
    posSource = ra !== null ? "pointing" : "none";
  }
  // 简化的视场直径：图像对角线
  const fov = scale && w && hh ? Math.hypot(w, hh) * scale : null;
  const tMin = num(h["MJD-OBS"]) ?? isoToMjd(h["DATE-OBS"]);
  let tMax = num(h["MJD-END"]) ?? isoToMjd(h["DATE-END"]);
  const exptime = num(h.TOTEXP) ?? num(h.EXPTIME) ?? num(h.EXPOSURE);
  if (tMin !== null && tMax === null && num(h.EXPTIME)) tMax = tMin + num(h.EXPTIME) / 86400;
  const band = filterBand(h.FILTER);
  return {
    dataproduct_type: "image",
    calib_level: h.CREATOR && /0hao-app/.test(h.CREATOR) ? 2 : 1,
    target_name: h.OBJECT ? String(h.OBJECT) : "",
    s_ra: ra, s_dec: dec, s_fov: fov, s_resolution: num(h.FWHMMED) && scale ? num(h.FWHMMED) * scale * 3600 : null,
    pos_source: posSource,
    t_min: tMin, t_max: tMax, t_exptime: exptime,
    t_resolution: num(h.EXPTIME),
    em_min: band.em_min, em_max: band.em_max, em_guessed: band.guessed,
    filter: h.FILTER ? String(h.FILTER) : "",
    instrument_name: [h.TELESCOP, h.INSTRUME].filter(Boolean).join(" / "),
    n_combine: num(h.NCOMBINE),
    qc_status: h.QCSTATUS ? String(h.QCSTATUS) : null,
    fwhm_px: num(h.FWHMMED),
    naxis1: w, naxis2: hh,
    site_lat: num(h.SITELAT), site_lon: num(h.SITELONG),
  };
}

// 球面角距（度）
export function sepDeg(ra1, dec1, ra2, dec2) {
  const r = Math.PI / 180;
  const a = Math.sin(((dec2 - dec1) * r) / 2) ** 2 + Math.cos(dec1 * r) * Math.cos(dec2 * r) * Math.sin(((ra2 - ra1) * r) / 2) ** 2;
  return (2 * Math.asin(Math.min(1, Math.sqrt(a)))) / r;
}

// ---------- VOTable ----------

export const OBSCORE_FIELDS = [
  ["obs_publisher_did", "char", null, "meta.ref.ivoid"],
  ["obs_id", "char", null, "meta.id"],
  ["obs_collection", "char", null, "meta.id"],
  ["dataproduct_type", "char", null, "meta.code.class"],
  ["calib_level", "int", null, "meta.code;obs.calib"],
  ["target_name", "char", null, "meta.id;src"],
  ["s_ra", "double", "deg", "pos.eq.ra"],
  ["s_dec", "double", "deg", "pos.eq.dec"],
  ["s_fov", "double", "deg", "phys.angSize;instr.fov"],
  ["s_resolution", "double", "arcsec", "pos.angResolution"],
  ["t_min", "double", "d", "time.start;obs.exposure"],
  ["t_max", "double", "d", "time.end;obs.exposure"],
  ["t_exptime", "double", "s", "time.duration;obs.exposure"],
  ["em_min", "double", "m", "em.wl;stat.min"],
  ["em_max", "double", "m", "em.wl;stat.max"],
  ["o_ucd", "char", null, "meta.ucd"],
  ["access_url", "char", null, "meta.ref.url"],
  ["access_format", "char", null, "meta.code.mime"],
  ["access_estsize", "long", "kbyte", "phys.size;meta.file"],
  ["facility_name", "char", null, "meta.id;instr.tel"],
  ["instrument_name", "char", null, "meta.id;instr"],
  ["obs_creator_name", "char", null, "meta.id"],
  ["obs_release_date", "char", null, "time.release"],
  ["data_rights", "char", null, "meta.code"],
  // 以下为本网络的扩展列
  ["rb_station_id", "char", null, "meta.id;instr.obsty"],
  ["rb_campaign_id", "char", null, "meta.id"],
  ["rb_filter", "char", null, "instr.filter"],
  ["rb_n_combine", "int", null, "meta.number"],
  ["rb_qc_status", "char", null, "meta.code.qual"],
  ["rb_license", "char", null, "meta.code"],
  ["rb_pos_source", "char", null, "meta.code"],
];

const xmlEsc = (s) => String(s).replace(/[&<>"]/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;" }[c]));

export function toVOTable(rows, { name = "obscore", description = "", overflow = false } = {}) {
  const fields = OBSCORE_FIELDS.map(([n, t, u, ucd]) =>
    `<FIELD name="${n}" datatype="${t}"${t === "char" ? ' arraysize="*"' : ""}${u ? ` unit="${u}"` : ""} ucd="${ucd}"/>`).join("\n      ");
  const trs = rows.map((r) => "<TR>" + OBSCORE_FIELDS.map(([n]) => `<TD>${r[n] === null || r[n] === undefined ? "" : xmlEsc(r[n])}</TD>`).join("") + "</TR>").join("\n");
  return `<?xml version="1.0" encoding="UTF-8"?>
<VOTABLE version="1.4" xmlns="http://www.ivoa.net/xml/VOTable/v1.3">
  <RESOURCE type="results">
    <INFO name="QUERY_STATUS" value="${overflow ? "OVERFLOW" : "OK"}"/>
    <TABLE name="${xmlEsc(name)}">
      <DESCRIPTION>${xmlEsc(description)}</DESCRIPTION>
      ${fields}
      <DATA><TABLEDATA>
${trs}
      </TABLEDATA></DATA>
    </TABLE>
  </RESOURCE>
</VOTABLE>
`;
}

export function votableError(msg) {
  return `<?xml version="1.0" encoding="UTF-8"?>
<VOTABLE version="1.4" xmlns="http://www.ivoa.net/xml/VOTable/v1.3">
  <RESOURCE type="results"><INFO name="QUERY_STATUS" value="ERROR">${xmlEsc(msg)}</INFO></RESOURCE>
</VOTABLE>
`;
}
