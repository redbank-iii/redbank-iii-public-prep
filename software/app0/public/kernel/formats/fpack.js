// 压缩 FITS（fpack / 分块压缩图像约定，.fz）：自研解码。
// 支持 RICE_1（必需）、GZIP_1、GZIP_2、HCOMPRESS_1（SMOOTH=0）、NOCOMPRESS；浮点量化（NO_DITHER / SUBTRACTIVE_DITHER_1 / _2）。
// PLIO_1 暂不支持（会给出明确提示）。
// 算法依据：W. Pence et al., "Tiled Image Convention for Storing Compressed Images in FITS Binary Tables" (FITS 注册约定)；
// R. White, P. Greenfield, "Astronomical image compression" (Rice 编码)；Park & Miller 最小标准随机数（量化抖动）。
import { fail, inflate, unshuffle } from "./util.js";
import { hdecompress } from "./hcompress.js";

function parseValue(s) {
  s = s.trimStart();
  if (s.startsWith("'")) {
    let out = "", i = 1;
    while (i < s.length) {
      if (s[i] === "'") { if (s[i + 1] === "'") { out += "'"; i += 2; continue; } break; }
      out += s[i++];
    }
    return out.trimEnd();
  }
  const v = s.split("/")[0].trim();
  if (v === "T") return true;
  if (v === "F") return false;
  const n = Number(v);
  return v === "" || Number.isNaN(n) ? v : n;
}

// 从 off 开始解析一个 HDU 头。返回 { hdr, cards, dataOffset }
export function parseHdu(u8, off) {
  const hdr = {}, cards = [];
  for (let p = off; p + 80 <= u8.length; p += 80) {
    let card = "";
    for (let i = 0; i < 80; i++) card += String.fromCharCode(u8[p + i]);
    const key = card.slice(0, 8).trim();
    if (key === "END") return { hdr, cards, dataOffset: Math.ceil((p + 80 - off) / 2880) * 2880 + off };
    if (card[8] === "=" ) { const v = parseValue(card.slice(10)); if (!(key in hdr)) hdr[key] = v; cards.push([key, v]); }
    else if (key === "HISTORY" || key === "COMMENT") cards.push([key, card.slice(8).trim()]);
  }
  return null;
}

function dataSize(hdr) {
  const n = hdr.NAXIS | 0;
  if (!n) return 0;
  let s = Math.abs(hdr.BITPIX) / 8;
  for (let i = 1; i <= n; i++) s *= hdr["NAXIS" + i] | 0;
  return (s + (hdr.PCOUNT | 0)) * (hdr.GCOUNT || 1);
}

// ---------- Rice ----------
const NONZERO = new Uint8Array(256);
for (let i = 1; i < 256; i++) NONZERO[i] = 32 - Math.clz32(i);

// 解码一个分块。bytepix = 1/2/4；返回 Int32Array(n)
export function riceDecode(c, n, blocksize, bytepix) {
  const out = new Int32Array(n);
  const fsbits = bytepix === 1 ? 3 : bytepix === 2 ? 4 : 5;
  const fsmax = bytepix === 1 ? 6 : bytepix === 2 ? 14 : 25;
  const bbits = 1 << fsbits;
  let p = 0;
  let lastpix = 0;
  for (let k = 0; k < bytepix; k++) lastpix = (lastpix << 8) | c[p++];
  const wrap = bytepix === 1 ? (v) => v & 0xff : bytepix === 2 ? (v) => (v << 16) >> 16 : (v) => v | 0;
  if (bytepix === 2) lastpix = (lastpix << 16) >> 16;
  let b = c[p++], nbits = 8;
  for (let i = 0; i < n;) {
    nbits -= fsbits;
    while (nbits < 0) { b = ((b << 8) | c[p++]) >>> 0; nbits += 8; }
    const fs = (b >>> nbits) - 1;
    b &= (1 << nbits) - 1;
    let imax = i + blocksize;
    if (imax > n) imax = n;
    if (fs < 0) {
      for (; i < imax; i++) out[i] = lastpix;
    } else if (fs === fsmax) {
      for (; i < imax; i++) {
        let k = bbits - nbits;
        let diff = k >= 32 ? 0 : (b << k) >>> 0;
        for (k -= 8; k >= 0; k -= 8) { b = c[p++]; diff = (diff | (b << k)) >>> 0; }
        if (nbits > 0) { b = c[p++]; diff = (diff | (b >>> -k)) >>> 0; b &= (1 << nbits) - 1; }
        else b = 0;
        const d = (diff & 1) === 0 ? diff >>> 1 : ~(diff >>> 1);
        lastpix = wrap(d + lastpix);
        out[i] = lastpix;
      }
    } else {
      for (; i < imax; i++) {
        while (b === 0) { nbits += 8; b = c[p++]; }
        const nzero = nbits - NONZERO[b];
        nbits -= nzero + 1;
        b ^= 1 << nbits;
        nbits -= fs;
        while (nbits < 0) { b = ((b << 8) | c[p++]) >>> 0; nbits += 8; }
        const diff = ((nzero << fs) | (b >>> nbits)) >>> 0;
        b &= (1 << nbits) - 1;
        const d = (diff & 1) === 0 ? diff >>> 1 : ~(diff >>> 1);
        lastpix = wrap(d + lastpix);
        out[i] = lastpix;
      }
    }
  }
  return out;
}

// ---------- 量化抖动随机数（与 CFITSIO fits_init_randoms 相同） ----------
const N_RANDOM = 10000;
let RAND = null;
function randoms() {
  if (RAND) return RAND;
  RAND = new Float32Array(N_RANDOM);
  const a = 16807, m = 2147483647;
  let seed = 1;
  for (let i = 0; i < N_RANDOM; i++) {
    const temp = a * seed;
    seed = temp - m * Math.trunc(temp / m);
    RAND[i] = seed / m;
  }
  if (seed !== 1043618065) fail("内部错误：随机数表校验失败");
  return RAND;
}

const NULL_VALUE = -2147483647, ZERO_VALUE = -2147483646;

function bigEndianInts(bytes, bp, n) {
  const out = new Int32Array(n);
  const dv = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const m = Math.min(n, Math.floor(bytes.byteLength / bp));
  if (bp === 1) for (let i = 0; i < m; i++) out[i] = bytes[i];
  else if (bp === 2) for (let i = 0; i < m; i++) out[i] = dv.getInt16(2 * i);
  else for (let i = 0; i < m; i++) out[i] = dv.getInt32(4 * i);
  return out;
}
function bigEndianFloats(bytes, bitpix, n) {
  const out = new Float32Array(n);
  const dv = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  if (bitpix === -32) for (let i = 0; i < n; i++) out[i] = dv.getFloat32(4 * i);
  else for (let i = 0; i < n; i++) out[i] = dv.getFloat64(8 * i);
  return out;
}

export function isFpack(u8) {
  // 主 HDU 是 SIMPLE 且 NAXIS=0，后面跟 ZIMAGE=T 的二进制表
  return u8.length > 2880 && String.fromCharCode(...u8.subarray(0, 6)) === "SIMPLE";
}

// 找到第一个压缩图像扩展；返回 { primary, ext, hduOffset }
export function findCompressed(u8) {
  let off = 0, primary = null;
  for (let k = 0; k < 64 && off < u8.length; k++) {
    const h = parseHdu(u8, off);
    if (!h) break;
    if (k === 0) primary = h;
    if (h.hdr.XTENSION === "BINTABLE" && h.hdr.ZIMAGE === true) return { primary, ext: h, hduOffset: off };
    off = h.dataOffset + Math.ceil(dataSize(h.hdr) / 2880) * 2880;
  }
  return { primary, ext: null };
}

const STRUCT_KEYS = /^(XTENSION|SIMPLE|BITPIX|NAXIS\d*|PCOUNT|GCOUNT|TFIELDS|TTYPE\d+|TFORM\d+|TUNIT\d+|TDIM\d+|TSCAL\d+|TZERO\d+|TNULL\d+|THEAP|EXTEND|ZIMAGE|ZCMPTYPE|ZBITPIX|ZNAXIS\d*|ZTILE\d+|ZNAME\d+|ZVAL\d+|ZQUANTIZ|ZDITHER0|ZSIMPLE|ZEXTEND|ZTENSION|ZPCOUNT|ZGCOUNT|ZHECKSUM|ZDATASUM|ZBLOCKED|CHECKSUM|DATASUM|EXTNAME|EXTVER|BZERO|BSCALE|BLANK|ZBLANK|ZSCALE|ZZERO)$/;

export async function decodeFpack(buf) {
  const u8 = buf instanceof Uint8Array ? buf : new Uint8Array(buf);
  const { primary, ext } = findCompressed(u8);
  if (!ext) fail("这个 .fz 文件里没有找到压缩图像（ZIMAGE）。");
  const H = ext.hdr;
  const cmp = String(H.ZCMPTYPE || "").toUpperCase().trim();
  const zbitpix = H.ZBITPIX, nax = H.ZNAXIS | 0;
  const dims = [], tile = [];
  for (let i = 1; i <= nax; i++) { dims.push(H["ZNAXIS" + i] | 0); tile.push(H["ZTILE" + i] ?? (i === 1 ? H.ZNAXIS1 : 1)); }
  if (nax < 2) fail("压缩 FITS 不是二维图像");
  const W = dims[0], Hh = dims[1], NP = nax >= 3 ? dims[2] : 1;
  if (nax > 3 && dims.slice(3).some((d) => d > 1)) fail("不支持超过三维的压缩 FITS");
  const params = {};
  for (let i = 1; i <= 9; i++) if (H["ZNAME" + i] !== undefined) params[String(H["ZNAME" + i]).toUpperCase().trim()] = H["ZVAL" + i];
  const quant = String(H.ZQUANTIZ || (zbitpix < 0 ? "NO_DITHER" : "")).toUpperCase().trim();
  const dither0 = H.ZDITHER0 | 0;
  const bzero = +(H.BZERO ?? 0), bscale = +(H.BSCALE ?? 1);
  // 表结构
  const nf = H.TFIELDS | 0, rowLen = H.NAXIS1 | 0, nrows = H.NAXIS2 | 0;
  const cols = {};
  let colOff = 0;
  const SIZES = { L: 1, X: 1, B: 1, I: 2, J: 4, K: 8, A: 1, E: 4, D: 8, C: 8, M: 16, P: 8, Q: 16 };
  for (let i = 1; i <= nf; i++) {
    const name = String(H["TTYPE" + i] || "").toUpperCase().trim();
    const form = String(H["TFORM" + i] || "").toUpperCase().trim();
    const m = form.match(/^(\d*)([LXBIJKAEDCMPQ])([A-Z]?)/);
    if (!m) fail("压缩 FITS 表格式无法识别：" + form);
    const rep = m[1] === "" ? 1 : +m[1];
    const type = m[2];
    cols[name] = { off: colOff, type, elem: m[3], rep };
    colOff += (type === "X" ? Math.ceil(rep / 8) : rep * SIZES[type]);
  }
  const tableStart = ext.dataOffset;
  const heapStart = tableStart + (H.THEAP ?? rowLen * nrows);
  const dv = new DataView(u8.buffer, u8.byteOffset, u8.byteLength);
  const ELEM = { B: 1, I: 2, J: 4, K: 8, E: 4, D: 8 };
  const desc = (row, col) => {
    const c = cols[col];
    if (!c) return null;
    const o = tableStart + row * rowLen + c.off;
    if (c.type === "P") return { n: dv.getInt32(o), off: dv.getInt32(o + 4), elem: c.elem };
    if (c.type === "Q") return { n: Number(dv.getBigInt64(o)), off: Number(dv.getBigInt64(o + 8)), elem: c.elem };
    return null;
  };
  const scalar = (row, col) => {
    const c = cols[col];
    if (!c) return undefined;
    const o = tableStart + row * rowLen + c.off;
    switch (c.type) {
      case "D": return dv.getFloat64(o);
      case "E": return dv.getFloat32(o);
      case "J": return dv.getInt32(o);
      case "I": return dv.getInt16(o);
      case "K": return Number(dv.getBigInt64(o));
    }
    return undefined;
  };
  const heapBytes = (d) => {
    const a = heapStart + d.off, len = d.n * (ELEM[d.elem] || 1);
    if (a + len > u8.length) fail("压缩 FITS 数据被截断：文件可能没有拷贝完整");
    return u8.subarray(a, a + len);
  };
  if (!["RICE_1", "RICE_ONE", "GZIP_1", "GZIP_2", "HCOMPRESS_1", "NOCOMPRESS"].includes(cmp)) {
    fail(`不支持的 FITS 压缩方式：${cmp || "未知"}。请用 funpack 解压后再导入。`);
  }
  const planes = Array.from({ length: NP }, () => new Float32Array(W * Hh));
  const tx = Math.ceil(W / tile[0]), ty = Math.ceil(Hh / tile[1]), tz = Math.ceil(NP / (tile[2] || 1));
  if (tx * ty * tz !== nrows) fail("压缩 FITS 的分块数与表行数不一致：文件可能损坏");
  const R = quant.startsWith("SUBTRACTIVE_DITHER") ? randoms() : null;
  const zblankKw = H.ZBLANK;
  const blank = H.BLANK;
  for (let row = 0; row < nrows; row++) {
    const ix = row % tx, iy = Math.floor(row / tx) % ty, iz = Math.floor(row / (tx * ty));
    const x0 = ix * tile[0], y0 = iy * tile[1], z0 = iz * (tile[2] || 1);
    const tw = Math.min(tile[0], W - x0), th = Math.min(tile[1], Hh - y0), td = Math.min(tile[2] || 1, NP - z0);
    const n = tw * th * td;
    let ints = null, floats = null;
    const d = desc(row, "COMPRESSED_DATA");
    if (d && d.n > 0) {
      const bytes = heapBytes(d);
      if (cmp === "RICE_1" || cmp === "RICE_ONE") {
        const bp = params.BYTEPIX ?? (zbitpix === 8 ? 1 : zbitpix === 16 ? 2 : 4);
        ints = riceDecode(bytes, n, params.BLOCKSIZE ?? 32, bp);
      } else if (cmp === "GZIP_1" || cmp === "GZIP_2") {
        let raw = await inflate(bytes, "gzip");
        const bp = zbitpix > 0 ? zbitpix / 8 : (H.ZSCALE !== undefined || cols.ZSCALE ? 4 : Math.abs(zbitpix) / 8);
        const quantized = zbitpix < 0 && (cols.ZSCALE || H.ZSCALE !== undefined);
        const isize = zbitpix < 0 && !quantized ? Math.abs(zbitpix) / 8 : bp;
        if (cmp === "GZIP_2") raw = unshuffle(raw, isize);
        if (zbitpix < 0 && !quantized) floats = bigEndianFloats(raw, zbitpix, n);
        else ints = bigEndianInts(raw, isize, n);
      } else if (cmp === "HCOMPRESS_1") {
        ints = hdecompress(bytes, n);
      } else if (cmp === "NOCOMPRESS") {
        if (zbitpix < 0) floats = bigEndianFloats(bytes, zbitpix, n);
        else ints = bigEndianInts(bytes, zbitpix / 8, n);
      }
    } else {
      // 无法量化的分块：GZIP_COMPRESSED_DATA 或 UNCOMPRESSED_DATA（原始浮点/整数）
      const g = desc(row, "GZIP_COMPRESSED_DATA"), u = desc(row, "UNCOMPRESSED_DATA");
      if (g && g.n > 0) {
        const raw = await inflate(heapBytes(g), "gzip");
        if (zbitpix < 0) floats = bigEndianFloats(raw, zbitpix, n); else ints = bigEndianInts(raw, zbitpix / 8, n);
      } else if (u && u.n > 0) {
        const bytes = heapBytes(u);
        if (zbitpix < 0) floats = bigEndianFloats(bytes, zbitpix, n); else ints = bigEndianInts(bytes, zbitpix / 8, n);
      } else fail("压缩 FITS 的某个分块没有数据：文件可能损坏");
    }
    let vals;
    if (floats) vals = floats;
    else {
      vals = new Float32Array(n);
      const zs = cols.ZSCALE ? scalar(row, "ZSCALE") : H.ZSCALE;
      const zz = cols.ZZERO ? scalar(row, "ZZERO") : H.ZZERO;
      const zb = cols.ZBLANK ? scalar(row, "ZBLANK") : zblankKw;
      if (zbitpix < 0 && zs !== undefined) {
        // 浮点量化还原
        if (R) {
          let iseed = (row + dither0 - 1) % N_RANDOM;
          let next = Math.trunc(R[iseed] * 500);
          const d2 = quant === "SUBTRACTIVE_DITHER_2";
          for (let i = 0; i < n; i++) {
            const v = ints[i];
            if (v === NULL_VALUE || (zb !== undefined && v === zb)) vals[i] = NaN;
            else if (d2 && v === ZERO_VALUE) vals[i] = 0;
            else vals[i] = (v - R[next] + 0.5) * zs + zz;
            next++;
            if (next === N_RANDOM) { iseed++; if (iseed === N_RANDOM) iseed = 0; next = Math.trunc(R[iseed] * 500); }
          }
        } else {
          for (let i = 0; i < n; i++) { const v = ints[i]; vals[i] = v === NULL_VALUE || (zb !== undefined && v === zb) ? NaN : v * zs + zz; }
        }
      } else {
        const nullv = zb ?? blank;
        for (let i = 0; i < n; i++) { const v = ints[i]; vals[i] = nullv !== undefined && v === nullv ? NaN : v * bscale + bzero; }
      }
    }
    if (floats && (bscale !== 1 || bzero !== 0)) for (let i = 0; i < n; i++) vals[i] = vals[i] * bscale + bzero;
    for (let z = 0; z < td; z++) for (let y = 0; y < th; y++) {
      const src = (z * th + y) * tw;
      planes[z0 + z].set(vals.subarray(src, src + tw), (y0 + y) * W + x0);
    }
  }
  // 头：主 HDU 的关键字 + 扩展里的原图关键字（去掉表结构与压缩专用关键字）
  const hdr = {};
  for (const src of [primary?.cards || [], ext.cards]) {
    for (const [k, v] of src) if (k !== "HISTORY" && k !== "COMMENT" && !STRUCT_KEYS.test(k) && !(k in hdr)) hdr[k] = v;
  }
  return {
    hdr, w: W, h: Hh, planes: NP >= 3 ? planes.slice(0, 3) : [planes[0]],
    source: { format: "FITS.fz", compression: cmp, quantize: zbitpix < 0 ? quant : undefined, zbitpix, tile, params, bitpix: zbitpix, bzero, bscale },
  };
}
