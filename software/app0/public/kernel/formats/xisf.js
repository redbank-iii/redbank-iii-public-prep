// XISF 1.0（PixInsight 开放格式）：自研解码。
// 支持：单通道 / RGB，UInt8/16/32、Float32/64，平面或交织存储，attachment / inline(base64/hex) / embedded 数据块，
// 压缩 zlib、lz4、lz4hc（含 "+sh" 字节重排）；zstd 暂不支持（会提示）。FITSKeyword 与常用 Property 映射为 FITS 关键字。
// 依据：XISF Version 1.0 Specification（pixinsight.com/doc/docs/XISF-1.0-spec）。
import { fail, inflate, unshuffle, ascii } from "./util.js";

export const isXisf = (u8) => u8.length >= 16 && ascii(u8, 0, 8) === "XISF0100";

function attrs(s) {
  const o = {};
  for (const m of s.matchAll(/([A-Za-z_:][\w:.-]*)\s*=\s*("([^"]*)"|'([^']*)')/g)) o[m[1]] = xmlUnescape(m[3] ?? m[4]);
  return o;
}
function xmlUnescape(s) {
  return s.replace(/&(lt|gt|amp|quot|apos|#(\d+)|#x([0-9a-f]+));/gi, (_, n, d, h) =>
    d ? String.fromCharCode(+d) : h ? String.fromCharCode(parseInt(h, 16)) : { lt: "<", gt: ">", amp: "&", quot: '"', apos: "'" }[n.toLowerCase()]);
}

// LZ4 块格式解压
export function lz4Block(src, outLen) {
  const out = new Uint8Array(outLen);
  let i = 0, o = 0;
  while (i < src.length) {
    const tok = src[i++];
    let lit = tok >> 4;
    if (lit === 15) { let b; do { b = src[i++]; lit += b; } while (b === 255); }
    out.set(src.subarray(i, i + lit), o); i += lit; o += lit;
    if (i >= src.length || o >= outLen) break;
    const off = src[i] | (src[i + 1] << 8); i += 2;
    let len = tok & 15;
    if (len === 15) { let b; do { b = src[i++]; len += b; } while (b === 255); }
    len += 4;
    if (!off || off > o) fail("XISF 的 LZ4 数据损坏");
    for (let k = 0; k < len; k++, o++) out[o] = out[o - off];
  }
  return out;
}

async function blockBytes(u8, el, body) {
  const loc = (el.location || "").split(":");
  let raw;
  if (loc[0] === "attachment") {
    const pos = +loc[1], size = +loc[2];
    if (pos + size > u8.length) fail("XISF 数据被截断：文件可能没有拷贝完整");
    raw = u8.subarray(pos, pos + size);
  } else if (loc[0] === "inline" || loc[0] === "embedded") {
    let txt = body || "";
    if (loc[0] === "embedded") { const m = txt.match(/<Data\b([^>]*)>([\s\S]*?)<\/Data>/); if (!m) fail("XISF 嵌入数据缺失"); txt = m[2]; if (!loc[1]) loc[1] = attrs(m[1]).encoding; }
    // inline：数据是元素自身的文本内容，去掉子元素（FITSKeyword、Property 等）
    if (loc[0] === "inline") txt = txt.replace(/<(\w+)\b[^>]*?\/>/g, "").replace(/<(\w+)\b[^>]*>[\s\S]*?<\/\1>/g, "").replace(/<[^>]*>/g, "");
    txt = txt.replace(/\s+/g, "");
    if ((loc[1] || "base64") === "hex") { raw = new Uint8Array(txt.length / 2); for (let i = 0; i < raw.length; i++) raw[i] = parseInt(txt.substr(2 * i, 2), 16); }
    else raw = Uint8Array.from(atob(txt), (c) => c.charCodeAt(0));
  } else fail(`不支持的 XISF 数据位置：${el.location}`);
  if (el.compression) {
    // codec[+sh]:uncompressed-size[:item-size]
    const [codecFull, usize, isize] = el.compression.split(":");
    const [codec, sh] = codecFull.toLowerCase().split("+");
    const outLen = +usize;
    // 分块压缩（subblocks 属性）：每块单独压缩
    const subs = el.subblocks ? el.subblocks.split(":").map((s) => s.split(",").map(Number)) : [[raw.length, outLen]];
    const out = new Uint8Array(outLen);
    let ip = 0, op = 0;
    for (const [cs, us] of subs) {
      const piece = raw.subarray(ip, ip + cs);
      let dec;
      if (codec === "zlib") dec = await inflate(piece, "deflate");
      else if (codec === "lz4" || codec === "lz4hc") dec = lz4Block(piece, us);
      else if (codec === "zstd") fail("这个 XISF 用 zstd 压缩，暂不支持。请在 PixInsight 里另存为 zlib 或 LZ4 压缩（或不压缩）。");
      else fail(`不支持的 XISF 压缩方式：${codec}`);
      out.set(dec.subarray(0, us), op);
      ip += cs; op += us;
    }
    raw = sh === "sh" ? unshuffle(out, +isize || 1) : out;
  }
  return raw;
}

const PROP_MAP = {
  "Instrument:ExposureTime": "EXPTIME",
  "Instrument:Camera:Name": "INSTRUME",
  "Instrument:Camera:Gain": "GAIN",
  "Instrument:Camera:ISOSpeed": "ISOSPEED",
  "Instrument:Sensor:Temperature": "CCD-TEMP",
  "Instrument:Filter:Name": "FILTER",
  "Instrument:Telescope:FocalLength": "FOCALLEN", // XISF 单位为米，下面换算
  "Instrument:Telescope:Name": "TELESCOP",
  "Observation:Object:Name": "OBJECT",
  "Observation:Time:Start": "DATE-OBS",
};

function propValue(a, body) {
  const t = (a.type || "").toLowerCase();
  const v = a.value ?? body?.trim();
  if (v === undefined) return undefined;
  if (/int|float|boolean/.test(t)) return t === "boolean" ? v === "true" || v === "1" : Number(v);
  return v;
}

export async function decodeXisf(buf) {
  const u8 = buf instanceof Uint8Array ? buf : new Uint8Array(buf);
  if (!isXisf(u8)) fail("不是 XISF 文件");
  const hlen = new DataView(u8.buffer, u8.byteOffset + 8, 4).getUint32(0, true);
  const xml = new TextDecoder().decode(u8.subarray(16, 16 + hlen));
  const im = xml.match(/<Image\b([^>]*?)(\/>|>([\s\S]*?)<\/Image>)/);
  if (!im) fail("XISF 文件里没有图像");
  const a = attrs(im[1]);
  const body = im[3] || "";
  const g = (a.geometry || "").split(":").map(Number);
  const w = g[0], h = g[1], nc = g.length > 3 ? g[g.length - 1] : g[2] || 1;
  if (g.length > 3) fail("不支持三维以上的 XISF 图像");
  if (!w || !h) fail("XISF 图像尺寸无效");
  const fmt = a.sampleFormat || "UInt16";
  const SZ = { UInt8: 1, UInt16: 2, UInt32: 4, UInt64: 8, Float32: 4, Float64: 8 };
  const bps = SZ[fmt];
  if (!bps || fmt === "UInt64") fail(`不支持的 XISF 像素格式：${fmt}`);
  if (a.colorSpace === "CIELab") fail("这个 XISF 是 CIE Lab 色彩空间，不是线性原始数据。");
  const data = await blockBytes(u8, a, body);
  const n = w * h;
  if (data.length < n * nc * bps) fail("XISF 图像数据不完整");
  const le = (a.byteOrder || "little") !== "big";
  const dv = new DataView(data.buffer, data.byteOffset, data.byteLength);
  const get = fmt === "UInt8" ? (i) => data[i] : fmt === "UInt16" ? (i) => dv.getUint16(2 * i, le) : fmt === "UInt32" ? (i) => dv.getUint32(4 * i, le)
    : fmt === "Float32" ? (i) => dv.getFloat32(4 * i, le) : (i) => dv.getFloat64(8 * i, le);
  const planar = (a.pixelStorage || "Planar") === "Planar";
  const planes = [];
  for (let c = 0; c < nc; c++) {
    const p = new Float32Array(n);
    if (planar) { const o = c * n; for (let i = 0; i < n; i++) p[i] = get(o + i); }
    else for (let i = 0; i < n; i++) p[i] = get(i * nc + c);
    planes.push(p);
  }
  // 头：FITSKeyword 优先，再用 Property 补充
  const hdr = {};
  for (const m of body.matchAll(/<FITSKeyword\b([^>]*)\/?>/g)) {
    const k = attrs(m[1]);
    const name = (k.name || "").toUpperCase().trim();
    if (!name || name === "HISTORY" || name === "COMMENT" || /^(SIMPLE|BITPIX|NAXIS\d*|EXTEND|BZERO|BSCALE|END)$/.test(name) || name in hdr) continue;
    let v = (k.value ?? "").trim();
    if (v.startsWith("'")) v = v.slice(1).replace(/'\s*$/, "").replace(/''/g, "'").trim();
    else if (v === "T" || v === "F") v = v === "T";
    else if (v !== "" && !Number.isNaN(Number(v))) v = Number(v);
    hdr[name] = v;
  }
  const props = {};
  for (const m of xml.matchAll(/<Property\b([^>]*?)(\/>|>([\s\S]*?)<\/Property>)/g)) {
    const p = attrs(m[1]);
    if (p.id) props[p.id] = propValue(p, m[3]);
  }
  for (const [id, key] of Object.entries(PROP_MAP)) {
    if (props[id] === undefined || key in hdr) continue;
    hdr[key] = key === "FOCALLEN" ? +(props[id] * 1000).toPrecision(6) : props[id];
  }
  const cfa = body.match(/<ColorFilterArray\b([^>]*)\/?>/);
  let bayer;
  if (cfa) {
    const c = attrs(cfa[1]);
    if (+c.width === 2 && +c.height === 2 && /^[RGB]{4}$/.test(c.pattern)) bayer = c.pattern;
  }
  if (!bayer && typeof hdr.BAYERPAT === "string" && /^[RGB]{4}$/.test(hdr.BAYERPAT.trim())) bayer = hdr.BAYERPAT.trim();
  if (bayer && nc === 1) hdr.BAYERPAT = bayer;
  // XISF 规范规定像素按自上而下存储；FITSKeyword 里的 ROWORDER 描述的是原 FITS 文件，记在 source 里
  const origRowOrder = hdr.ROWORDER;
  hdr.ROWORDER = "TOP-DOWN";
  if (a.imageType && !hdr.IMAGETYP) hdr.IMAGETYP = a.imageType;
  // 浮点数据的取值范围（bounds），默认 [0,1]
  const bounds = a.bounds ? a.bounds.split(":").map(Number) : undefined;
  const out = {
    hdr, w, h, planes: nc >= 3 ? planes.slice(0, 3) : [planes[0]],
    source: { format: "XISF", sampleFormat: fmt, colorSpace: a.colorSpace || "Gray", channels: nc, compression: a.compression || "none", pixelStorage: a.pixelStorage || "Planar", bounds, origRowOrder, properties: props },
  };
  if (bayer && nc === 1) out.bayer = bayer;
  return out;
}
