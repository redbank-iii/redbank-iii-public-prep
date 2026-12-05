// FITS 读写。支持只解码某一行带（配合 load(item, start, end) 按字节区间读取）。

function parseValue(s) {
  s = s.trimStart();
  if (s.startsWith("'")) {
    let out = "", i = 1;
    while (i < s.length) {
      if (s[i] === "'") {
        if (s[i + 1] === "'") { out += "'"; i += 2; continue; }
        break;
      }
      out += s[i++];
    }
    return out.trimEnd();
  }
  const v = s.split("/")[0].trim();
  if (v === "T") return true;
  if (v === "F") return false;
  const n = Number(v);
  return Number.isNaN(n) ? v : n;
}

// 解析主头。返回 { hdr, dataOffset }；头不完整时抛错（调用方可读更多字节重试）
export function parseHeader(buf) {
  const u8 = new Uint8Array(buf);
  const hdr = {};
  let off = 0, last = null;
  for (;;) {
    if (off + 2880 > u8.length) {
      const e = new Error("FITS 头不完整：文件可能损坏或不是 FITS 格式");
      e.code = "HDR_SHORT";
      throw e;
    }
    for (let i = 0; i < 36; i++) {
      const card = String.fromCharCode.apply(null, u8.subarray(off + i * 80, off + i * 80 + 80));
      const key = card.slice(0, 8).trim();
      if (key === "END") return { hdr, dataOffset: off + 2880 };
      if (key === "CONTINUE" && last && typeof hdr[last] === "string" && hdr[last].endsWith("&")) {
        // 长字符串续行（FITS 标准 4.2.1.2）
        const v = parseValue(card.slice(8));
        hdr[last] = hdr[last].slice(0, -1) + (typeof v === "string" ? v : "");
        continue;
      }
      if (card[8] === "=" && !(key in hdr)) { hdr[key] = parseValue(card.slice(10)); last = key; }
      else last = null;
    }
    off += 2880;
  }
}

// 头信息 → 数据布局
export function layout(hdr, dataOffset) {
  const bitpix = hdr.BITPIX, w = hdr.NAXIS1 | 0, h = hdr.NAXIS2 | 0;
  const np = hdr.NAXIS >= 3 ? hdr.NAXIS3 | 0 : 1;
  if (!w || !h) throw new Error("这个 FITS 文件里没有图像数据");
  if (![8, 16, 32, -32, -64].includes(bitpix)) throw new Error(`不支持的像素格式 BITPIX=${bitpix}`);
  const bpp = Math.abs(bitpix) / 8;
  return { hdr, dataOffset, w, h, np, bitpix, bpp, bzero: +hdr.BZERO || 0, bscale: hdr.BSCALE ?? 1, rowBytes: w * bpp };
}

// 读取头信息（只读文件开头几 KB）
export async function readInfo(item, load) {
  let n = 2880 * 4;
  for (let tries = 0; tries < 6; tries++) {
    const buf = await load(item, 0, n);
    try {
      const { hdr, dataOffset } = parseHeader(buf);
      return layout(hdr, dataOffset);
    } catch (e) {
      if (e.code !== "HDR_SHORT" || buf.byteLength < n) throw e;
      n *= 4;
    }
  }
  throw new Error("FITS 头太长，无法读取");
}

// 把一段原始字节（文件中从 byteStart 开始）解码为 rows 行物理值
// buf：ArrayBuffer；返回 Float32Array(nRows*w)
export function decodeRows(buf, info, y0, nRows, plane = 0, byteStart = null, out = null) {
  const { w, h, bitpix, bpp, bzero, bscale, dataOffset } = info;
  const n = nRows * w;
  if (!out) out = new Float32Array(n);
  const fileOff = dataOffset + (plane * h + y0) * w * bpp;
  const base = fileOff - (byteStart ?? fileOff);
  if (base < 0 || base + n * bpp > buf.byteLength) throw new Error("图像数据被截断：文件可能没有拷贝完整");
  const dv = new DataView(buf, base, n * bpp);
  const s = bscale, z = bzero;
  switch (bitpix) {
    case 8: { const u = new Uint8Array(buf, base, n); for (let i = 0; i < n; i++) out[i] = u[i] * s + z; break; }
    case 16:
      if (s === 1) for (let i = 0; i < n; i++) out[i] = dv.getInt16(2 * i) + z;
      else for (let i = 0; i < n; i++) out[i] = dv.getInt16(2 * i) * s + z;
      break;
    case 32: for (let i = 0; i < n; i++) out[i] = dv.getInt32(4 * i) * s + z; break;
    case -32: for (let i = 0; i < n; i++) { const v = dv.getFloat32(4 * i); out[i] = v * s + z; } break;
    case -64: for (let i = 0; i < n; i++) out[i] = dv.getFloat64(8 * i) * s + z; break;
  }
  return out;
}

// 读取某平面的 [y0, y0+nRows) 行
export async function readRows(item, load, info, y0, nRows, plane = 0, out = null) {
  const a = info.dataOffset + (plane * info.h + y0) * info.rowBytes;
  const b = a + nRows * info.rowBytes;
  const buf = await load(item, a, b);
  return decodeRows(buf, info, y0, nRows, plane, a, out);
}

// 整幅解码（兼容旧接口）。返回 { hdr, w, h, planes }
export function parseFITS(buf) {
  const { hdr, dataOffset } = parseHeader(buf);
  const info = layout(hdr, dataOffset);
  if (dataOffset + info.w * info.h * info.np * info.bpp > buf.byteLength) throw new Error("图像数据被截断：文件可能没有拷贝完整");
  const planes = [];
  for (let p = 0; p < info.np; p++) planes.push(decodeRows(buf, info, 0, info.h, p, 0));
  return { hdr, w: info.w, h: info.h, planes };
}

function card(key, val, comment = "") {
  let v;
  if (typeof val === "string") v = ("'" + val.replace(/'/g, "''").padEnd(8) + "'").padEnd(20);
  else if (typeof val === "boolean") v = (val ? "T" : "F").padStart(20);
  else v = String(val).padStart(20);
  return (key.padEnd(8) + "= " + v + (comment ? " / " + comment : "")).slice(0, 80).padEnd(80);
}

function asciiOnly(s) {
  // FITS 头只允许 ASCII 可打印字符
  return String(s).replace(/[^\x20-\x7e]/g, "?");
}

// 写 32 位浮点 FITS。planes 为 1 或 3 个平面。
// extra：额外关键字；extra.HISTORY 可为字符串数组。
// 若 planes.meta 存在（runPipeline 返回的 linear 带有），自动并入其 header/history，
// 且 planes.meta.topDown 为真时按 FITS 惯例翻转为自下而上存储并写 ROWORDER。
export function writeFITS(planes, w, h, extra = {}) {
  const meta = planes.meta || {};
  const ex = { ...(meta.header || {}), ...extra };
  const history = [...(meta.history || []), ...([].concat(extra.HISTORY || []))];
  delete ex.HISTORY;
  const topDown = !!meta.topDown;
  const cards = [card("SIMPLE", true), card("BITPIX", -32), card("NAXIS", planes.length > 1 ? 3 : 2),
    card("NAXIS1", w), card("NAXIS2", h)];
  if (planes.length > 1) cards.push(card("NAXIS3", planes.length));
  if (topDown) cards.push(card("ROWORDER", "BOTTOM-UP", "Order of the rows in image array"));
  for (const [k, v] of Object.entries(ex)) {
    if (v === undefined || v === null || k === "ROWORDER") continue;
    cards.push(card(k.slice(0, 8).toUpperCase(), typeof v === "string" ? asciiOnly(v) : v));
  }
  for (const line of history) {
    const s = asciiOnly(line);
    for (let i = 0; i < Math.max(1, s.length); i += 72) cards.push(("HISTORY " + s.slice(i, i + 72)).padEnd(80));
  }
  cards.push("END".padEnd(80));
  const hdrLen = Math.ceil(cards.length / 36) * 2880;
  const dataLen = w * h * planes.length * 4;
  const out = new Uint8Array(hdrLen + Math.ceil(dataLen / 2880) * 2880);
  const head = cards.join("").padEnd(hdrLen);
  for (let i = 0; i < hdrLen; i++) out[i] = head.charCodeAt(i);
  const dv = new DataView(out.buffer, hdrLen);
  let o = 0;
  for (const p of planes) {
    for (let y = 0; y < h; y++) {
      const sy = topDown ? h - 1 - y : y;
      const row = sy * w;
      for (let x = 0; x < w; x++, o += 4) dv.setFloat32(o, p[row + x]);
    }
  }
  return out;
}
