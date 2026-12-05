// 测试侧独立的 FITS 读写（不依赖内核，用来交叉验证内核、生成各种 BITPIX 测试数据）
import fs from "node:fs";

function parseVal(s) {
  const t = s.trimStart();
  if (t.startsWith("'")) {
    let out = "", i = 1, closed = false;
    while (i < t.length) {
      if (t[i] === "'") { if (t[i + 1] === "'") { out += "'"; i += 2; continue; } closed = true; break; }
      out += t[i++];
    }
    return { v: out.replace(/\s+$/, ""), str: true, closed };
  }
  const v = t.split("/")[0].trim();
  if (v === "T") return { v: true }; if (v === "F") return { v: false };
  if (v === "") return { v: null };
  const n = Number(v.replace(/D/i, "E"));
  return { v: Number.isNaN(n) ? v : n };
}

// 返回 { hdr, cards, dataOffset }；支持 CONTINUE 长字符串、HIERARCH；缺 END 抛错
export function parseHeader(buf) {
  const u8 = new Uint8Array(buf);
  const hdr = {}, cards = [];
  let last = null;
  for (let off = 0; ; off += 2880) {
    if (off + 2880 > u8.length) throw new Error("FITS 头不完整（没有 END）");
    for (let i = 0; i < 36; i++) {
      const card = String.fromCharCode.apply(null, u8.subarray(off + i * 80, off + i * 80 + 80));
      cards.push(card);
      let key = card.slice(0, 8).trim();
      if (key === "END") return { hdr, cards, dataOffset: off + 2880 };
      if (key === "CONTINUE" && last && typeof hdr[last] === "string" && hdr[last].endsWith("&")) {
        const p = parseVal(card.slice(8));
        if (p.str) hdr[last] = hdr[last].slice(0, -1) + p.v;
        continue;
      }
      let rest;
      if (key === "HIERARCH") { const eq = card.indexOf("="); if (eq < 0) continue; key = card.slice(9, eq).trim(); rest = card.slice(eq + 1); }
      else if (card[8] === "=" && card[9] === " ") rest = card.slice(10);
      else { last = null; continue; }
      if (key in hdr) { last = null; continue; }
      hdr[key] = parseVal(rest).v; last = key;
    }
  }
}

export function readFITS(buf) {
  if (buf instanceof Buffer) buf = buf.buffer.slice(buf.byteOffset, buf.byteOffset + buf.byteLength);
  const { hdr, dataOffset } = parseHeader(buf);
  const w = hdr.NAXIS1, h = hdr.NAXIS2, np = hdr.NAXIS >= 3 ? hdr.NAXIS3 : 1, bp = hdr.BITPIX;
  const bz = hdr.BZERO || 0, bs = hdr.BSCALE ?? 1, n = w * h, bpp = Math.abs(bp) / 8;
  if (dataOffset + n * np * bpp > buf.byteLength) throw new Error("数据被截断");
  const dv = new DataView(buf, dataOffset), planes = [];
  for (let p = 0; p < np; p++) {
    const o = new Float32Array(n), base = p * n * bpp;
    const rd = { 8: (i) => dv.getUint8(base + i), 16: (i) => dv.getInt16(base + 2 * i), 32: (i) => dv.getInt32(base + 4 * i),
      64: (i) => Number(dv.getBigInt64(base + 8 * i)), "-32": (i) => dv.getFloat32(base + 4 * i), "-64": (i) => dv.getFloat64(base + 8 * i) }[bp];
    if (!rd) throw new Error("BITPIX " + bp);
    for (let i = 0; i < n; i++) o[i] = rd(i) * bs + bz;
    planes.push(o);
  }
  return { hdr, w, h, planes };
}

export const readFITSFile = (p) => readFITS(fs.readFileSync(p));

export function card(key, val, comment = "") {
  let v;
  if (typeof val === "string") v = ("'" + val.replace(/'/g, "''").padEnd(8) + "'").padEnd(20);
  else if (typeof val === "boolean") v = (val ? "T" : "F").padStart(20);
  else v = String(val).padStart(20);
  return (key.padEnd(8) + "= " + v + (comment ? " / " + comment : "")).slice(0, 80).padEnd(80);
}

// 把物理值写成指定 BITPIX；整数类型按 (v - bzero)/bscale 取整并截断到范围
// opts: { bitpix, bzero, bscale, extra: {KEY: val}, rawCards: [80 字符卡片], noEnd }
export function writeFITS(planes, w, h, opts = {}) {
  const bp = opts.bitpix ?? -32, bz = opts.bzero ?? 0, bs = opts.bscale ?? 1;
  const cards = [card("SIMPLE", true), card("BITPIX", bp), card("NAXIS", planes.length > 1 ? 3 : 2), card("NAXIS1", w), card("NAXIS2", h)];
  if (planes.length > 1) cards.push(card("NAXIS3", planes.length));
  if (bz) cards.push(card("BZERO", bz)); if (bs !== 1) cards.push(card("BSCALE", bs));
  for (const [k, v] of Object.entries(opts.extra || {})) cards.push(card(k, v));
  for (const c of opts.rawCards || []) cards.push(c.padEnd(80).slice(0, 80));
  if (!opts.noEnd) cards.push("END".padEnd(80));
  const hdrLen = Math.ceil(cards.length / 36) * 2880, bpp = Math.abs(bp) / 8, n = w * h;
  const out = new Uint8Array(hdrLen + Math.ceil((n * planes.length * bpp) / 2880) * 2880);
  const head = cards.join("").padEnd(hdrLen);
  for (let i = 0; i < hdrLen; i++) out[i] = head.charCodeAt(i);
  const dv = new DataView(out.buffer, hdrLen);
  const lim = { 8: [0, 255], 16: [-32768, 32767], 32: [-2147483648, 2147483647] }[bp];
  let o = 0;
  for (const p of planes) for (let i = 0; i < n; i++) {
    let v = (p[i] - bz) / bs;
    if (lim) v = Math.min(lim[1], Math.max(lim[0], Math.round(v)));
    switch (bp) {
      case 8: dv.setUint8(o, v); break; case 16: dv.setInt16(o, v); break; case 32: dv.setInt32(o, v); break;
      case 64: dv.setBigInt64(o, BigInt(Math.round(v))); break; case -32: dv.setFloat32(o, v); break; case -64: dv.setFloat64(o, v); break;
    }
    o += bpp;
  }
  return out;
}
