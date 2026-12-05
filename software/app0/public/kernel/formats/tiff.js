// TIFF 读取（自研）：8/16/32 位整数与 32/64 位浮点，单通道 / RGB(A)，条带或瓦片，
// 压缩：无、LZW、Deflate（zlib）、PackBits；预测器 2（水平差分）与 3（浮点）。BigTIFF 也支持。
// DNG 复用这里的 IFD 解析（见 dng.js）。
import { fail, inflate, isoDate } from "./util.js";

const TYPE_SIZE = { 1: 1, 2: 1, 3: 2, 4: 4, 5: 8, 6: 1, 7: 1, 8: 2, 9: 4, 10: 8, 11: 4, 12: 8, 13: 4, 16: 8, 17: 8, 18: 8 };

export function isTiff(u8) {
  return u8.length >= 8 && ((u8[0] === 0x49 && u8[1] === 0x49 && (u8[2] === 42 || u8[2] === 43) && u8[3] === 0) ||
    (u8[0] === 0x4d && u8[1] === 0x4d && u8[2] === 0 && (u8[3] === 42 || u8[3] === 43)));
}

// 解析整个 TIFF 的 IFD 树。返回 { le, ifds: [ifd...] }，ifd = Map(tag → values[])，
// ifd.sub = 子 IFD 列表（SubIFDs 330），ifd.exif = EXIF IFD
export function parseTiff(buf) {
  const u8 = new Uint8Array(buf);
  if (!isTiff(u8)) fail("不是 TIFF 文件");
  const le = u8[0] === 0x49;
  const dv = new DataView(u8.buffer, u8.byteOffset, u8.byteLength);
  const big = (le ? dv.getUint16(2, true) : dv.getUint16(2, false)) === 43;
  const u16 = (o) => dv.getUint16(o, le), u32 = (o) => dv.getUint32(o, le);
  const u64 = (o) => Number(dv.getBigUint64(o, le));
  const seen = new Set();
  function readVal(type, o) {
    switch (type) {
      case 1: case 7: case 2: return u8[o];
      case 6: return dv.getInt8(o);
      case 3: return u16(o);
      case 8: return dv.getInt16(o, le);
      case 4: case 13: return u32(o);
      case 9: return dv.getInt32(o, le);
      case 5: { const d = u32(o + 4); return d ? u32(o) / d : 0; }
      case 10: { const d = dv.getInt32(o + 4, le); return d ? dv.getInt32(o, le) / d : 0; }
      case 11: return dv.getFloat32(o, le);
      case 12: return dv.getFloat64(o, le);
      case 16: case 18: return u64(o);
      case 17: return Number(dv.getBigInt64(o, le));
    }
    return 0;
  }
  function readIfd(off, depth = 0) {
    if (!off || off >= u8.length || seen.has(off) || depth > 6) return null;
    seen.add(off);
    const ifd = new Map();
    const n = big ? u64(off) : u16(off);
    const es = big ? 20 : 12, hs = big ? 8 : 2;
    if (off + hs + n * es > u8.length) return null;
    for (let i = 0; i < n; i++) {
      const e = off + hs + i * es;
      const tag = u16(e), type = u16(e + 2), cnt = big ? u64(e + 4) : u32(e + 4);
      const sz = TYPE_SIZE[type];
      if (!sz) continue;
      const bytes = sz * cnt;
      const inl = big ? 8 : 4;
      const vo = bytes <= inl ? e + (big ? 12 : 8) : (big ? u64(e + 12) : u32(e + 8));
      if (vo + bytes > u8.length) continue;
      if (type === 2) { let s = ""; for (let k = 0; k < cnt; k++) { const c = u8[vo + k]; if (!c) break; s += String.fromCharCode(c); } ifd.set(tag, s.trim()); continue; }
      if ((type === 7 || type === 1) && cnt > 64) { ifd.set(tag, { offset: vo, length: cnt }); continue; }
      const arr = new Array(Math.min(cnt, 1 << 20));
      for (let k = 0; k < arr.length; k++) arr[k] = readVal(type, vo + k * sz);
      ifd.set(tag, arr);
    }
    const nextOff = off + hs + n * es;
    ifd.next = big ? u64(nextOff) : (nextOff + 4 <= u8.length ? u32(nextOff) : 0);
    ifd.sub = [];
    for (const so of [].concat(ifd.get(330) || [])) { const s = readIfd(so, depth + 1); if (s) ifd.sub.push(s); }
    if (ifd.has(34665)) ifd.exif = readIfd(ifd.get(34665)[0], depth + 1);
    if (ifd.has(34853)) ifd.gps = readIfd(ifd.get(34853)[0], depth + 1);
    return ifd;
  }
  const ifds = [];
  let off = big ? u64(8) : u32(4);
  while (off && ifds.length < 64) {
    const ifd = readIfd(off);
    if (!ifd) break;
    ifds.push(ifd);
    off = ifd.next;
  }
  return { le, big, u8, dv, ifds };
}

export const first = (ifd, tag, def) => { const v = ifd?.get(tag); return v === undefined ? def : Array.isArray(v) ? v[0] : v; };

// ---------- 解压 ----------
function lzwDecode(src, expected) {
  const out = new Uint8Array(expected);
  let op = 0, bitPos = 0;
  const dict = new Array(4096);
  let dictLen = 258, codeLen = 9, prev = null;
  for (let i = 0; i < 256; i++) dict[i] = [i];
  const total = src.length * 8;
  const read = () => {
    if (bitPos + codeLen > total) return 257;
    let v = 0;
    for (let k = 0; k < codeLen; k++) {
      const b = bitPos + k;
      v = (v << 1) | ((src[b >> 3] >> (7 - (b & 7))) & 1);
    }
    bitPos += codeLen;
    return v;
  };
  for (;;) {
    const code = read();
    if (code === 257) break;
    if (code === 256) { dictLen = 258; codeLen = 9; prev = null; continue; }
    let entry;
    if (code < dictLen && dict[code]) entry = dict[code];
    else if (prev) entry = prev.concat(prev[0]);
    else break;
    for (let k = 0; k < entry.length && op < expected; k++) out[op++] = entry[k];
    if (prev && dictLen < 4096) dict[dictLen++] = prev.concat(entry[0]);
    prev = entry;
    if (dictLen + 1 >= (1 << codeLen) && codeLen < 12) codeLen++;
    if (op >= expected) break;
  }
  return out;
}

function packBits(src, expected) {
  const out = new Uint8Array(expected);
  let i = 0, o = 0;
  while (i < src.length && o < expected) {
    const n = (src[i++] << 24) >> 24;
    if (n >= 0) { for (let k = 0; k <= n && o < expected; k++) out[o++] = src[i++]; }
    else if (n !== -128) { const v = src[i++]; for (let k = 0; k < 1 - n && o < expected; k++) out[o++] = v; }
  }
  return out;
}

export async function decompress(comp, src, expected) {
  switch (comp) {
    case 1: return src;
    case 5: return lzwDecode(src, expected);
    case 8: case 32946: return inflate(src, "deflate");
    case 32773: return packBits(src, expected);
    default: return null;
  }
}

// 把一块（条带/瓦片）解压后的字节变成样本数组（Float32Array），处理字节序与预测器
function samplesOf(bytes, bps, fmt, le, n) {
  const out = new Float32Array(n);
  const dv = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const avail = Math.min(n, Math.floor((bytes.byteLength * 8) / bps));
  if (bps === 8) for (let i = 0; i < avail; i++) out[i] = fmt === 2 ? (bytes[i] << 24) >> 24 : bytes[i];
  else if (bps === 16) for (let i = 0; i < avail; i++) out[i] = fmt === 2 ? dv.getInt16(2 * i, le) : fmt === 3 ? f16(dv.getUint16(2 * i, le)) : dv.getUint16(2 * i, le);
  else if (bps === 32) for (let i = 0; i < avail; i++) out[i] = fmt === 3 ? dv.getFloat32(4 * i, le) : fmt === 2 ? dv.getInt32(4 * i, le) : dv.getUint32(4 * i, le);
  else if (bps === 64 && fmt === 3) for (let i = 0; i < avail; i++) out[i] = dv.getFloat64(8 * i, le);
  else if (bps < 16) { // 打包的 10/12/14 位等（MSB 优先）
    let bit = 0;
    for (let i = 0; i < avail; i++) {
      let v = 0;
      for (let k = 0; k < bps; k++, bit++) v = (v << 1) | ((bytes[bit >> 3] >> (7 - (bit & 7))) & 1);
      out[i] = v;
    }
  } else fail(`不支持 ${bps} 位 TIFF 样本`);
  return out;
}
function f16(h) {
  const s = h & 0x8000 ? -1 : 1, e = (h >> 10) & 31, m = h & 1023;
  if (e === 0) return s * m * 2 ** -24;
  if (e === 31) return m ? NaN : s * Infinity;
  return s * (1 + m / 1024) * 2 ** (e - 15);
}

// 浮点预测器（3）：先字节差分还原，再把按字节平面分组的大端字节重组
function undoFloatPredictor(bytes, w, rows, spp, bps) {
  const bpsB = bps / 8, rowLen = w * spp * bpsB, out = new Uint8Array(bytes.length);
  for (let r = 0; r < rows; r++) {
    const row = bytes.subarray(r * rowLen, (r + 1) * rowLen);
    for (let i = spp; i < rowLen; i++) row[i] = (row[i] + row[i - spp]) & 255;
    const n = w * spp;
    for (let i = 0; i < n; i++) for (let b = 0; b < bpsB; b++) out[r * rowLen + i * bpsB + (bpsB - 1 - b)] = row[b * n + i];
  }
  return out; // 结果为小端
}

// 读出 IFD 描述的图像。返回 { w, h, spp, bps, planes: Float32Array[] }
export async function readImage(t, ifd, opts = {}) {
  const { u8, le } = t;
  const w = first(ifd, 256), h = first(ifd, 257);
  if (!w || !h) fail("TIFF 里没有图像尺寸");
  const spp = first(ifd, 277, 1);
  const bpsArr = [].concat(ifd.get(258) || [1]);
  const bps = bpsArr[0];
  const fmt = first(ifd, 339, 1);
  const comp = first(ifd, 259, 1);
  const pred = first(ifd, 317, 1);
  const planar = first(ifd, 284, 1);
  const tiled = ifd.has(322);
  const tw = tiled ? first(ifd, 322) : w;
  const th = tiled ? first(ifd, 323) : first(ifd, 278, h);
  const offs = [].concat(ifd.get(tiled ? 324 : 273) || []);
  const cnts = [].concat(ifd.get(tiled ? 325 : 279) || []);
  if (!offs.length) fail("TIFF 里没有图像数据");
  if (comp === 6 || comp === 7 || comp === 34892) {
    if (opts.jpeg) return opts.jpeg({ w, h, spp, bps, tw, th, tiled, offs, cnts, planar });
    fail("这个 TIFF 用 JPEG 压缩（有损），不是原始数据，暂不支持。请导出为无压缩或 LZW/ZIP 压缩的 16 位 TIFF。");
  }
  const planes = Array.from({ length: spp }, () => new Float32Array(w * h));
  const across = Math.ceil(w / tw), down = Math.ceil(h / th);
  const perPlane = across * down;
  const chunkSpp = planar === 2 ? 1 : spp;
  for (let ci = 0; ci < offs.length; ci++) {
    const p0 = planar === 2 ? Math.floor(ci / perPlane) : 0;
    const k = ci % perPlane;
    const tx = (k % across) * tw, ty = Math.floor(k / across) * th;
    if (p0 >= spp || ty >= h) continue;
    const rows = tiled ? th : Math.min(th, h - ty);
    const cw = tiled ? tw : w;
    const n = cw * rows * chunkSpp;
    const expected = Math.ceil((cw * chunkSpp * bps) / 8) * rows;
    let raw = u8.subarray(offs[ci], offs[ci] + (cnts[ci] ?? expected));
    let bytes = await decompress(comp, raw, expected);
    if (!bytes) fail(`不支持的 TIFF 压缩方式（${comp}）。请导出为无压缩或 LZW/ZIP 压缩的 TIFF。`);
    let littleOut = le;
    if (pred === 3) { bytes = undoFloatPredictor(Uint8Array.from(bytes.subarray(0, expected)), cw, rows, chunkSpp, bps); littleOut = true; }
    const s = samplesOf(bytes, bps, fmt, littleOut, n);
    if (pred === 2) {
      const mod = bps === 8 ? 256 : bps === 16 ? 65536 : 2 ** 32;
      for (let r = 0; r < rows; r++) {
        const o = r * cw * chunkSpp;
        for (let i = chunkSpp; i < cw * chunkSpp; i++) {
          let v = s[o + i] + s[o + i - chunkSpp];
          if (fmt !== 3) { v %= mod; if (fmt === 2 && v >= mod / 2) v -= mod; if (fmt !== 2 && v < 0) v += mod; }
          s[o + i] = v;
        }
      }
    }
    const ww = Math.min(cw, w - tx), hh = Math.min(rows, h - ty);
    for (let y = 0; y < hh; y++) {
      const dst = (ty + y) * w + tx;
      const src = y * cw * chunkSpp;
      if (chunkSpp === 1) planes[p0].set(s.subarray(src, src + ww), dst);
      else for (let x = 0; x < ww; x++) for (let c = 0; c < spp; c++) planes[c][dst + x] = s[src + x * spp + c];
    }
  }
  return { w, h, spp, bps, fmt, planes };
}

// TIFF 元数据 → 标准化 FITS 关键字（EXIF 曝光、ISO、时间、相机、镜头）
export function tiffMeta(ifd0, exif) {
  const hdr = {};
  const make = first(ifd0, 271, ""), model = first(ifd0, 272, "");
  const inst = model.startsWith(make) ? model : `${make} ${model}`.trim();
  if (inst) hdr.INSTRUME = inst;
  const et = first(exif, 33434), iso = first(exif, 34855), fn = first(exif, 33437), fl = first(exif, 37386);
  if (et > 0) hdr.EXPTIME = +et.toPrecision(6);
  if (iso > 0) hdr.ISOSPEED = iso;
  if (fl > 0) hdr.FOCALLEN = +fl.toPrecision(5);
  if (fn > 0) hdr.FOCRATIO = +fn.toPrecision(4);
  const lens = first(exif, 42036, "");
  if (lens) hdr.LENS = lens;
  const dt = first(exif, 36867) || first(ifd0, 306);
  const m = typeof dt === "string" && dt.match(/^(\d{4}):(\d\d):(\d\d) (\d\d):(\d\d):(\d\d)/);
  if (m) hdr["DATE-LOC"] = isoDate(Date.UTC(+m[1], m[2] - 1, +m[3], +m[4], +m[5], +m[6]));
  return hdr;
}

// 一些软件（Siril、PixInsight、APP）把 FITS 头存在 ImageDescription 里（80 字符卡片或 "KEY = value" 行）
function fitsFromDescription(desc) {
  const hdr = {};
  if (typeof desc !== "string" || !/=/.test(desc)) return hdr;
  const cards = desc.includes("\n") ? desc.split(/\r?\n/) : desc.match(/.{1,80}/g) || [];
  for (const c of cards) {
    const m = c.match(/^([A-Z0-9_-]{1,8})\s*=\s*(.*)$/);
    if (!m) continue;
    let v = m[2].trim();
    if (v.startsWith("'")) v = v.slice(1).replace(/'.*$/, "").trim();
    else { v = v.split("/")[0].trim(); const n = Number(v); if (v !== "" && !Number.isNaN(n)) v = n; else if (v === "T") v = true; else if (v === "F") v = false; }
    if (!(m[1] in hdr)) hdr[m[1]] = v;
  }
  return hdr;
}

export async function decodeTiff(buf) {
  const t = parseTiff(buf);
  // 取第一个全分辨率图像（NewSubfileType bit0 = 缩略图）
  const all = [];
  for (const ifd of t.ifds) { all.push(ifd); all.push(...ifd.sub); }
  const main = all.find((d) => !(first(d, 254, 0) & 1) && d.has(256)) || t.ifds[0];
  const img = await readImage(t, main);
  const photometric = first(main, 262, 1);
  const extra = [].concat(main.get(338) || []).length;
  let planes = img.planes;
  if (photometric === 2 && img.spp >= 3) planes = planes.slice(0, 3);
  else if (img.spp - extra >= 3 && photometric !== 32803) planes = planes.slice(0, 3);
  else planes = planes.slice(0, 1);
  if (photometric === 0) { // WhiteIsZero
    const max = img.fmt === 3 ? 1 : 2 ** img.bps - 1;
    for (const p of planes) for (let i = 0; i < p.length; i++) p[i] = max - p[i];
  }
  if (photometric === 3) fail("这个 TIFF 是调色板（索引色）图像，不是天文原始数据。");
  const hdr = { ...fitsFromDescription(first(t.ifds[0], 270)), ...tiffMeta(t.ifds[0], t.ifds[0].exif) };
  hdr.ROWORDER = "TOP-DOWN";
  for (const k of ["SIMPLE", "BITPIX", "NAXIS", "NAXIS1", "NAXIS2", "NAXIS3", "BZERO", "BSCALE", "EXTEND", "END"]) delete hdr[k];
  return {
    hdr, w: img.w, h: img.h, planes,
    source: { format: "TIFF", bitsPerSample: img.bps, sampleFormat: img.fmt === 3 ? "float" : img.fmt === 2 ? "int" : "uint", samplesPerPixel: img.spp, compression: first(main, 259, 1), photometric },
  };
}
