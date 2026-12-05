// 业余天文常见原始数据格式 → 统一帧结构
//   decodeFrame(name, arrayBuffer) → { hdr, w, h, planes: Float32Array[], bayer?, xtrans?, source: { format, ... } }
//   decodeVideo(name, file)        → { count, w, h, hdr, source, frame(i) }（按需逐帧读取）
//   prepareGroups(groups, load)    → 把非 FITS 的帧转成内存里的 FITS，交给现有 runPipeline（只读 FITS）处理
// planes 按文件存储顺序（hdr.ROWORDER 说明行序）；数值为原始 ADU（RAW 未减黑电平，黑/白电平在 hdr.BLKLEVEL / hdr.SATURATE）。
import { fail, extOf, ascii } from "./util.js";
import { isTiff, parseTiff, decodeTiff } from "./tiff.js";
import { isDng, decodeDng } from "./dng.js";
import { decodeRaw } from "./raw.js";
import { decodeFpack, findCompressed } from "./fpack.js";
import { isXisf, decodeXisf } from "./xisf.js";
import { decodeVideo, parseCaptureLog } from "./video.js";

export { decodeVideo, parseCaptureLog };

export const RAW_EXTS = ["cr2", "cr3", "crw", "nef", "nrw", "arw", "srf", "sr2", "raf", "orf", "rw2", "rwl", "pef", "dng", "srw", "3fr", "iiq", "erf", "kdc", "mos", "mrw", "x3f"];
export const FITS_EXTS = ["fit", "fits", "fts"];
export const FRAME_EXTS = [...FITS_EXTS, "fz", "xisf", "tif", "tiff", ...RAW_EXTS];
export const VIDEO_EXTS = ["ser", "avi"];

// 按扩展名 + 魔数识别。head 至少给前 16 字节（越多越准）
export function detectFormat(name, head) {
  const ext = extOf(name);
  const u8 = head ? (head instanceof Uint8Array ? head : new Uint8Array(head)) : new Uint8Array(0);
  if (u8.length >= 14 && ascii(u8, 0, 14) === "LUCAM-RECORDER") return "ser";
  if (u8.length >= 12 && ascii(u8, 0, 4) === "RIFF" && ascii(u8, 8, 12) === "AVI ") return "avi";
  if (isXisf(u8)) return "xisf";
  if (u8.length >= 9 && ascii(u8, 0, 9) === "SIMPLE  =") return ext === "fz" ? "fits-fz" : "fits";
  if (u8.length >= 15 && ascii(u8, 0, 15) === "FUJIFILMCCD-RAW") return "raw";
  if (u8.length >= 12 && ascii(u8, 4, 8) === "ftyp") return "raw"; // CR3（ISO BMFF）
  if (u8.length >= 4 && ((u8[0] === 0x49 && u8[1] === 0x49 && (u8[2] === 0x52 || u8[2] === 0x55)) || (u8[0] === 0x4d && u8[1] === 0x4d && u8[2] === 0x4f))) return "raw"; // ORF（IIRO/IIRS/MMOR）、RW2（IIU）
  if (isTiff(u8)) {
    if (ext === "dng") return "dng";
    if (RAW_EXTS.includes(ext)) return "raw";
    return "tiff"; // tif/tiff；真正是不是 DNG 在解码时再看 DNGVersion 标签
  }
  if (VIDEO_EXTS.includes(ext)) return ext;
  if (ext === "fz") return "fits-fz";
  if (FITS_EXTS.includes(ext)) return "fits";
  if (ext === "xisf") return "xisf";
  if (ext === "tif" || ext === "tiff") return "tiff";
  if (ext === "dng") return "dng";
  if (RAW_EXTS.includes(ext)) return "raw";
  return null;
}

export const isVideoName = (name) => VIDEO_EXTS.includes(extOf(name));
export const isSupportedName = (name) => FRAME_EXTS.includes(extOf(name)) || VIDEO_EXTS.includes(extOf(name));
export const needsConversion = (name) => {
  const e = extOf(name);
  return !FITS_EXTS.includes(e);
};

// 普通（非压缩）FITS：交给内核自带的 fits.js；这里只为统一接口而读整幅
async function decodePlainFits(buf) {
  const { parseFITS } = await import("../fits.js");
  const r = parseFITS(buf);
  const hdr = { ...r.hdr };
  for (const k of ["SIMPLE", "BITPIX", "NAXIS", "NAXIS1", "NAXIS2", "NAXIS3", "EXTEND", "BZERO", "BSCALE"]) delete hdr[k];
  const out = { hdr, w: r.w, h: r.h, planes: r.planes.length >= 3 ? r.planes.slice(0, 3) : [r.planes[0]], source: { format: "FITS", bitpix: r.hdr.BITPIX } };
  const bp = String(r.hdr.BAYERPAT || "").trim().toUpperCase();
  if (/^[RGB]{4}$/.test(bp) && out.planes.length === 1) out.bayer = bp;
  return out;
}

export async function decodeFrame(name, buf, opts = {}) {
  const u8 = buf instanceof Uint8Array ? buf : new Uint8Array(buf);
  const fmt = detectFormat(name, u8.subarray(0, 64));
  const ext = extOf(name);
  switch (fmt) {
    case "fits": {
      // 主 HDU 没有数据、后面是压缩图像的，也按 fpack 处理（有些软件不用 .fz 扩展名）
      const c = findCompressed(u8.subarray(0, Math.min(u8.length, 2880 * 64)));
      if (c.ext) return decodeFpack(u8);
      return decodePlainFits(u8.buffer.byteLength === u8.length ? u8.buffer : u8.slice().buffer);
    }
    case "fits-fz": return decodeFpack(u8);
    case "xisf": return decodeXisf(u8);
    case "tiff": {
      if (isDng(parseTiff(u8))) return decodeDngAny(u8, opts);
      return decodeTiff(u8);
    }
    case "dng": return decodeDngAny(u8, opts);
    case "raw": return decodeRaw(u8, ext.toUpperCase() || "RAW");
    case "ser": case "avi": fail("这是视频文件，请用 decodeVideo 逐帧读取。");
  }
  fail(`无法识别的文件格式：${name}。支持 FITS / .fz / XISF / TIFF / DNG / 相机 RAW / SER / AVI。`);
}

// DNG：先用自研解码器；遇到不支持的变体（如 JPEG XL 压缩）再交给 LibRaw
async function decodeDngAny(u8, opts) {
  if (opts.dng === "libraw") return decodeRaw(u8, "DNG");
  try {
    return await decodeDng(u8);
  } catch (e) {
    if (opts.dng === "own" || /有损|Lossy/.test(e.message)) throw e;
    const r = await decodeRaw(u8, "DNG");
    r.source.fallbackFrom = "dng.js: " + e.message;
    return r;
  }
}

// ---------- X-Trans 简单插值（供现有只认拜耳/RGB 的流水线使用） ----------
// 每个像素的每种颜色 = 3×3（不够时 5×5）邻域里该颜色像素的平均。只为让 X-Trans 能进现有流程，不追求画质。
export function demosaicXTrans(plane, w, h, xtrans) {
  const col = (r, c) => "RGB".indexOf(xtrans[((r % 6) + 6) % 6][((c % 6) + 6) % 6]);
  const offs = [];
  for (let r = 0; r < 6; r++) for (let c = 0; c < 6; c++) {
    const per = [[], [], []];
    for (const rad of [1, 2]) {
      for (let k = 0; k < 3; k++) {
        if (per[k].length) continue;
        for (let dy = -rad; dy <= rad; dy++) for (let dx = -rad; dx <= rad; dx++) if (col(r + dy, c + dx) === k) per[k].push([dy, dx]);
      }
    }
    offs.push(per);
  }
  const out = [new Float32Array(w * h), new Float32Array(w * h), new Float32Array(w * h)];
  for (let y = 0; y < h; y++) for (let x = 0; x < w; x++) {
    const per = offs[(y % 6) * 6 + (x % 6)], i = y * w + x;
    for (let k = 0; k < 3; k++) {
      if (col(y, x) === k) { out[k][i] = plane[i]; continue; }
      let s = 0, n = 0;
      for (const [dy, dx] of per[k]) {
        const yy = y + dy, xx = x + dx;
        if (yy < 0 || yy >= h || xx < 0 || xx >= w) continue;
        s += plane[yy * w + xx]; n++;
      }
      out[k][i] = n ? s / n : plane[i];
    }
  }
  return out;
}

// ---------- 统一帧 → FITS 字节 ----------
function card(key, val) {
  let v;
  if (typeof val === "string") v = ("'" + val.replace(/[^\x20-\x7e]/g, "?").replace(/'/g, "''").slice(0, 66).padEnd(8) + "'").padEnd(20);
  else if (typeof val === "boolean") v = (val ? "T" : "F").padStart(20);
  else v = String(val).padStart(20);
  return (key.padEnd(8) + "= " + v).slice(0, 80).padEnd(80);
}
const SKIP_KEYS = /^(SIMPLE|BITPIX|NAXIS\d*|EXTEND|BZERO|BSCALE|BLANK|END|XTENSION|PCOUNT|GCOUNT)$/;

// opts.subtractBlack：按 source.black 图样减去黑电平（RAW）。opts.history：附加 HISTORY 行
// 隐私字段（GPS、机身序列号、作者）永远不写。
export function frameToFITS(frame, opts = {}) {
  let { w, h, planes } = frame;
  const hdr = { ...frame.hdr };
  const history = [...(opts.history || [])];
  const src = frame.source || {};
  let blackCell = null, per = 0;
  if (opts.subtractBlack && Array.isArray(src.black) && src.black.some((b) => b)) {
    blackCell = src.black; per = src.blackPatternSize || Math.round(Math.sqrt(blackCell.length));
  }
  let uniformBlack = blackCell && blackCell.every((b) => b === blackCell[0]) && src.blackUniform !== false && !src.blackDeltaH && !src.blackDeltaV;
  if (frame.xtrans) {
    let p = planes[0];
    if (blackCell) { p = Float32Array.from(p); for (let y = 0; y < h; y++) for (let x = 0; x < w; x++) p[y * w + x] -= blackCell[(y % per) * per + (x % per)]; }
    planes = demosaicXTrans(p, w, h, frame.xtrans);
    delete hdr.BAYERPAT;
    history.push("X-Trans CFA interpolated to RGB (3x3/5x5 same-colour mean) for the Bayer/RGB pipeline");
    if (blackCell) history.push(`Black level subtracted (mean ${hdr.BLKLEVEL})`);
    blackCell = null; uniformBlack = false;
  }
  // 能否用 16 位整数无损存（BZERO 吸收统一的黑电平）
  let int16 = !frame.xtrans;
  if (int16) {
    outer: for (const p of planes) for (let i = 0; i < p.length; i += 1) { const v = p[i]; if (v !== Math.round(v) || v < 0 || v > 65535) { int16 = false; break outer; } }
  }
  if (blackCell && !uniformBlack) int16 = false;
  const ubl = uniformBlack ? blackCell[0] : 0;
  const bitpix = int16 ? 16 : -32;
  if (blackCell) {
    history.push(`Black level subtracted (${uniformBlack ? ubl : "per CFA position: " + blackCell.join(",")})`);
    if (hdr.SATURATE !== undefined) hdr.SATURATE = +(hdr.SATURATE - (uniformBlack ? ubl : Math.min(...blackCell))).toFixed(2);
    hdr.BLKLEVEL = 0;
  }
  const cards = [card("SIMPLE", true), card("BITPIX", bitpix), card("NAXIS", planes.length > 1 ? 3 : 2), card("NAXIS1", w), card("NAXIS2", h)];
  if (planes.length > 1) cards.push(card("NAXIS3", planes.length));
  if (int16) { cards.push(card("BZERO", 32768 - (blackCell ? ubl : 0))); cards.push(card("BSCALE", 1)); }
  const priv = new Set(src.privateFields || []);
  for (const [k0, v] of Object.entries(hdr)) {
    const k = k0.toUpperCase().slice(0, 8);
    if (v === undefined || v === null || SKIP_KEYS.test(k) || priv.has(k0) || typeof v === "object") continue;
    if (typeof v === "number" && !Number.isFinite(v)) continue;
    cards.push(card(k, v));
  }
  for (const line of history) {
    const s = String(line).replace(/[^\x20-\x7e]/g, "?");
    for (let i = 0; i < Math.max(1, s.length); i += 72) cards.push(("HISTORY " + s.slice(i, i + 72)).padEnd(80));
  }
  cards.push("END".padEnd(80));
  const hdrLen = Math.ceil(cards.length / 36) * 2880;
  const bpp = int16 ? 2 : 4;
  const dataLen = w * h * planes.length * bpp;
  const out = new Uint8Array(hdrLen + Math.ceil(dataLen / 2880) * 2880);
  const head = cards.join("").padEnd(hdrLen);
  for (let i = 0; i < hdrLen; i++) out[i] = head.charCodeAt(i);
  const dv = new DataView(out.buffer, hdrLen);
  let o = 0;
  for (const p of planes) {
    if (int16) for (let i = 0; i < p.length; i++, o += 2) dv.setInt16(o, p[i] - 32768);
    else if (blackCell) for (let y = 0; y < h; y++) for (let x = 0; x < w; x++, o += 4) dv.setFloat32(o, p[y * w + x] - blackCell[(y % per) * per + (x % per)]);
    else for (let i = 0; i < p.length; i++, o += 4) dv.setFloat32(o, p[i]);
  }
  return out;
}

// ---------- 接入现有流水线 ----------
// groups 里不是 FITS 的帧：读入 → decodeFrame → 转成内存 FITS（Blob），其余不动。
// RAW 默认减去黑电平（对亮/暗/平/偏置场一致地减，校准关系不变；没有偏置场时平场也正确）。
// 视频（SER/AVI）属于幸运成像流程，这里明确拒绝。
export async function prepareGroups(groups, load, env = {}) {
  const { log = () => {}, progress = () => {}, signal, subtractBlack = true } = env;
  if (!groups) return groups;
  const keys = ["lights", "darks", "flats", "biases"];
  const todo = [];
  for (const k of keys) for (const it of groups[k] || []) if (needsConversion(it.name || it.path || "")) todo.push(it);
  if (!todo.length) return groups;
  const videos = todo.filter((it) => isVideoName(it.name || it.path));
  if (videos.length) fail(`${videos[0].name} 是行星/月面视频（SER/AVI），需要幸运成像流程，深空叠加流程不能直接处理。请只选择单张照片（FITS、相机 RAW、TIFF、XISF）。`);
  const ld = load || ((item) => (item.file ? item.file.arrayBuffer() : import("node:fs/promises").then((f) => f.readFile(item.path)).then((b) => b.buffer.slice(b.byteOffset, b.byteOffset + b.byteLength))));
  const conv = new Map();
  let n = 0;
  const formats = new Set();
  for (const it of todo) {
    if (signal?.aborted) { const e = new Error("已取消"); e.name = "AbortError"; throw e; }
    progress(0.005 * (++n / todo.length), `读取 ${it.name}（${n}/${todo.length}）`, "masters");
    let frame;
    try {
      frame = await decodeFrame(it.name || it.path, await ld(it));
    } catch (e) {
      if (e?.name === "UserError") { e.message = `${it.name}：${e.message}`; throw e; }
      throw e;
    }
    formats.add(frame.source.format);
    const bytes = frameToFITS(frame, { subtractBlack, history: [`Converted from ${frame.source.format}${frame.source.decoder ? " by " + frame.source.decoder : ""}: ${String(it.name).replace(/[^\x20-\x7e]/g, "?")}`] });
    const blob = typeof File !== "undefined" ? new File([bytes], it.name, { type: "application/fits" }) : new Blob([bytes], { type: "application/fits" });
    conv.set(it, { name: it.name, file: blob, source: { ...frame.source, gps: undefined } });
  }
  log(`已把 ${todo.length} 个文件（${[...formats].join("、")}）转换为内部 FITS`);
  const out = {};
  for (const k of keys) out[k] = (groups[k] || []).map((it) => conv.get(it) || it);
  return out;
}
