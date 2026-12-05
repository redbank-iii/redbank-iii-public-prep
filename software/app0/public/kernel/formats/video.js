// 行星/月面视频：SER 与 AVI。按需逐帧读取（每次只读一帧的字节区间），不把整个视频载入内存。
// decodeVideo(name, src) → { count, w, h, hdr, source, frame(i) → Promise<统一帧结构>, close() }
import { fail, ascii, makeReader, isoDate } from "./util.js";

// ---------- SER ----------
// 规范：SER format description v3（Heiko Wilkens, Grischa Hahn），头 178 字节，之后是帧数据，末尾可选时间戳表。
const SER_COLOR = { 0: "MONO", 8: "RGGB", 9: "GRBG", 10: "GBRG", 11: "BGGR", 16: "CYYM", 17: "YCMY", 18: "YMCY", 19: "MYYC", 100: "RGB", 101: "BGR" };
const TICKS_EPOCH = 621355968000000000n; // 0001-01-01 到 1970-01-01 的 100ns 计数

function serTime(ticks) {
  if (!ticks || ticks <= TICKS_EPOCH) return undefined;
  return Number((ticks - TICKS_EPOCH) / 10000n);
}

async function openSer(r, name) {
  const head = new Uint8Array(await r.read(0, 178));
  if (ascii(head, 0, 14) !== "LUCAM-RECORDER") fail("不是 SER 文件");
  const dv = new DataView(head.buffer);
  const colorId = dv.getInt32(18, true), leFlag = dv.getInt32(22, true);
  const w = dv.getInt32(26, true), h = dv.getInt32(30, true), depth = dv.getInt32(34, true);
  let count = dv.getInt32(38, true);
  const str = (a, b) => ascii(head, a, b).replace(/\0.*$/s, "").trim();
  const observer = str(42, 82), instrument = str(82, 122), telescope = str(122, 162);
  const tUtc = dv.getBigInt64(170, true);
  const color = SER_COLOR[colorId];
  if (!color) fail(`不支持的 SER 颜色格式（ColorID=${colorId}）`);
  if (/^(CYYM|YCMY|YMCY|MYYC)$/.test(color)) fail("这个 SER 是 CMY 滤色阵列，暂不支持。");
  const nc = color === "RGB" || color === "BGR" ? 3 : 1;
  const bpp = depth > 8 ? 2 : 1;
  const frameBytes = w * h * nc * bpp;
  if (!w || !h || frameBytes <= 0) fail("SER 头信息无效");
  const maxCount = Math.floor((r.size - 178) / frameBytes);
  if (count > maxCount) count = maxCount; // 录制中断的文件
  // 末尾时间戳表（每帧 8 字节 UTC ticks）
  let stamps = null;
  const tsOff = 178 + count * frameBytes;
  if (r.size >= tsOff + count * 8 && count > 0) stamps = new DataView(await r.read(tsOff, tsOff + count * 8));
  // 字节序：规范里 LittleEndian=1 表示小端；但很多软件写 0 却存小端数据。=1 照办，=0 时用第一帧判断。
  let le = true;
  if (bpp === 2 && leFlag === 0 && depth < 16) {
    const s = new DataView(await r.read(178, 178 + Math.min(frameBytes, 1 << 16)));
    let overLE = 0, overBE = 0;
    const lim = 1 << depth;
    for (let i = 0; i + 1 < s.byteLength; i += 2) { if (s.getUint16(i, true) >= lim) overLE++; if (s.getUint16(i, false) >= lim) overBE++; }
    le = overLE <= overBE;
  } else if (bpp === 2 && leFlag === 0 && depth === 16) le = true;
  else le = true;
  const hdr = { ROWORDER: "TOP-DOWN" };
  if (instrument) hdr.INSTRUME = instrument;
  if (telescope) hdr.TELESCOP = telescope;
  if (observer) hdr.OBSERVER = observer;
  if (nc === 1 && color !== "MONO") Object.assign(hdr, { BAYERPAT: color, XBAYROFF: 0, YBAYROFF: 0 });
  const t0 = serTime(tUtc);
  return {
    count, w, h, hdr,
    source: { format: "SER", colorId, color, bitDepth: depth, littleEndianFlag: leFlag, littleEndian: le, frameBytes, observer, instrument, telescope, dateUtc: isoDate(t0), hasTimestamps: !!stamps },
    async frame(i) {
      if (!(i >= 0 && i < count)) fail(`帧号超出范围：${i}`);
      const a = 178 + i * frameBytes;
      const buf = await r.read(a, a + frameBytes);
      const u8 = new Uint8Array(buf), d = new DataView(buf);
      const n = w * h;
      const planes = Array.from({ length: nc }, () => new Float32Array(n));
      for (let k = 0; k < n * nc; k++) {
        const v = bpp === 1 ? u8[k] : d.getUint16(2 * k, le);
        const c = k % nc;
        planes[color === "BGR" ? 2 - c : c][(k / nc) | 0] = v;
      }
      const fh = { ...hdr };
      const t = stamps ? serTime(stamps.getBigInt64(i * 8, true)) : undefined;
      if (t) fh["DATE-OBS"] = isoDate(t);
      else if (t0 && i === 0) fh["DATE-OBS"] = isoDate(t0);
      const out = { hdr: fh, w, h, planes, source: { format: "SER", frame: i, count, bitDepth: depth, name } };
      if (hdr.BAYERPAT) out.bayer = hdr.BAYERPAT;
      return out;
    },
  };
}

// ---------- AVI ----------
// RIFF AVI（含 OpenDML AVIX 扩展）。支持未压缩 DIB（8 位灰度调色板、24/32 位 BGR）、Y800/Y8/GREY、Y16、
// 以及打包 YUV（YUY2/UYVY，只取亮度）。MJPEG、H.264、HuffYUV 等压缩编码不支持（会提示）。
async function openAvi(r, name) {
  const rd = async (a, n) => new DataView(await r.read(a, a + n));
  const fourcc = (d, o) => String.fromCharCode(d.getUint8(o), d.getUint8(o + 1), d.getUint8(o + 2), d.getUint8(o + 3));
  const top = await rd(0, 12);
  if (fourcc(top, 0) !== "RIFF" || fourcc(top, 8) !== "AVI ") fail("不是 AVI 文件");
  let strf = null, strh = null, palette = null, vidStream = -1, streamIdx = -1;
  const frames = []; // [offset, size]（数据起点）
  let moviStart = 0, idx1 = null, superIdx = [];
  const moviRanges = [];
  // 递归遍历 LIST，只读块头
  async function walk(a, end, depth) {
    while (a + 8 <= end) {
      const h = await rd(a, 12);
      const id = fourcc(h, 0), size = h.getUint32(4, true);
      const next = a + 8 + size + (size & 1);
      if (id === "LIST" || id === "RIFF") {
        const type = fourcc(h, 8);
        if (type === "movi") { if (!moviStart) moviStart = a + 8; moviRanges.push([a + 12, Math.min(next, r.size)]); }
        else if (type === "strl") { streamIdx++; await walk(a + 12, Math.min(next, r.size), depth + 1); }
        else if (depth < 4) await walk(a + 12, Math.min(next, r.size), depth + 1);
      } else if (id === "strh") {
        const d = await rd(a + 8, Math.min(size, 56));
        if (fourcc(d, 0) === "vids" && vidStream < 0) { vidStream = streamIdx; strh = { handler: fourcc(d, 4), scale: d.getUint32(20, true), rate: d.getUint32(24, true), length: d.getUint32(32, true) }; }
      } else if (id === "strf" && streamIdx === vidStream && !strf) {
        const d = await rd(a + 8, size);
        strf = { w: d.getInt32(4, true), h: d.getInt32(8, true), bits: d.getUint16(14, true), comp: d.getUint32(16, true), compStr: fourcc(d, 16), clrUsed: d.getUint32(32, true) };
        const hs = d.getUint32(0, true);
        if (strf.bits <= 8) {
          const nPal = strf.clrUsed || 1 << strf.bits;
          palette = new Float32Array(nPal);
          let gray = true;
          for (let k = 0; k < nPal && hs + k * 4 + 3 < size; k++) {
            const b = d.getUint8(hs + k * 4), g = d.getUint8(hs + k * 4 + 1), rr = d.getUint8(hs + k * 4 + 2);
            palette[k] = (rr + g + b) / 3;
            if (rr !== g || g !== b) gray = false;
          }
          strf.grayPalette = gray;
        }
      } else if (id === "indx" && streamIdx === vidStream) {
        const d = await rd(a + 8, size);
        const longsPer = d.getUint16(0, true), type = d.getUint8(3), n = d.getUint32(4, true);
        if (type === 0) for (let k = 0; k < n; k++) superIdx.push(Number(d.getBigUint64(24 + k * longsPer * 4, true)));
      } else if (id === "idx1") {
        idx1 = [a + 8, size];
      }
      a = next;
      if (depth === 0 && a >= r.size) break;
    }
  }
  // 没有索引时顺序扫描 movi（只读块头）
  async function scanMovi(a, end) {
    while (a + 8 <= end) {
      const h = await rd(a, 12);
      const id = fourcc(h, 0), size = h.getUint32(4, true);
      if (id === "LIST") { a += 12; continue; }
      if (/^\d\d(db|dc)$/.test(id) && +id.slice(0, 2) === Math.max(0, vidStream)) frames.push([a + 8, size]);
      a += 8 + size + (size & 1);
    }
  }
  // 顶层 RIFF 列表（RIFF AVI、RIFF AVIX…）；movi 的逐块扫描只在没有索引时才做
  let a = 0;
  const riffs = [];
  while (a + 12 <= r.size) {
    const h = await rd(a, 12);
    if (fourcc(h, 0) !== "RIFF") break;
    const size = h.getUint32(4, true);
    riffs.push([a, a + 8 + size]);
    a += 8 + size + (size & 1);
  }
  for (const [s, e] of riffs) await walk(s + 12, Math.min(e, r.size), 0);
  if (!strf) fail("AVI 里没有视频流");
  // 索引：OpenDML 标准索引优先，其次 idx1，最后顺序扫描
  if (superIdx.length) {
    for (const off of superIdx) {
      const h = await rd(off, 8);
      const size = h.getUint32(4, true);
      const d = await rd(off + 8, size);
      const longsPer = d.getUint16(0, true), n = d.getUint32(4, true);
      const base = Number(d.getBigUint64(12, true));
      for (let k = 0; k < n; k++) {
        const o = d.getUint32(24 + k * longsPer * 4, true), sz = d.getUint32(28 + k * longsPer * 4, true) & 0x7fffffff;
        frames.push([base + o, sz]);
      }
    }
  } else if (idx1) {
    const d = await rd(idx1[0], idx1[1]);
    const n = Math.floor(idx1[1] / 16);
    const want = String(Math.max(0, vidStream)).padStart(2, "0");
    let rel = null;
    for (let k = 0; k < n; k++) {
      const id = fourcc(d, k * 16);
      if (id.slice(0, 2) !== want || !/(db|dc)$/.test(id)) continue;
      const off = d.getUint32(k * 16 + 8, true), sz = d.getUint32(k * 16 + 12, true);
      if (rel === null) { // 偏移可能相对 movi（"movi" 四字节处）或是绝对偏移
        const probe = await rd(off, 4);
        rel = fourcc(probe, 0) !== id;
      }
      frames.push([(rel ? moviStart : 0) + off + 8, sz]);
    }
  } else for (const [s, e] of moviRanges) await scanMovi(s, e);
  const w = strf.w, h = Math.abs(strf.h), bottomUp = strf.h > 0;
  const cs = strf.compStr.replace(/\0/g, " ");
  let kind;
  if (strf.comp === 0 && strf.bits === 8) kind = "pal8";
  else if (strf.comp === 0 && (strf.bits === 24 || strf.bits === 32)) kind = "bgr";
  else if (strf.comp === 0 && strf.bits === 16) kind = "y16"; // 一些天文软件把 16 位灰度存成 BI_RGB 16
  else if (/^(Y800|Y8  |GREY)$/.test(cs)) kind = "y8";
  else if (/^(Y16 |Y1  )$/.test(cs) || (cs.startsWith("Y1") && strf.bits === 16)) kind = "y16";
  else if (cs === "YUY2" || cs === "YUYV") kind = "yuy2";
  else if (cs === "UYVY") kind = "uyvy";
  else fail(`这个 AVI 的视频编码（${cs.trim() || strf.comp}）是压缩格式，暂不支持。请在采集软件里改用 SER 或未压缩 AVI，或先用 PIPP / Siril 转成 SER。`);
  const nc = kind === "bgr" ? 3 : 1;
  const stride = kind === "pal8" || kind === "bgr" || kind === "y16" && strf.comp === 0 ? Math.ceil((w * strf.bits) / 32) * 4 : kind === "y16" ? w * 2 : kind === "y8" ? w : w * 2;
  const flip = (kind === "pal8" || kind === "bgr" || (kind === "y16" && strf.comp === 0)) && bottomUp;
  const hdr = { ROWORDER: "TOP-DOWN" };
  return {
    count: frames.length, w, h, hdr,
    source: { format: "AVI", codec: cs.trim() || "DIB", bits: strf.bits, kind, grayPalette: strf.grayPalette, fps: strh?.scale ? strh.rate / strh.scale : undefined, bottomUp, openDML: superIdx.length > 0 },
    async frame(i) {
      if (!(i >= 0 && i < frames.length)) fail(`帧号超出范围：${i}`);
      const [off, size] = frames[i];
      const need = stride * h;
      if (size && size < need) fail(`AVI 第 ${i + 1} 帧数据不完整`);
      const buf = await r.read(off, off + need);
      const u8 = new Uint8Array(buf), d = new DataView(buf);
      const planes = Array.from({ length: nc }, () => new Float32Array(w * h));
      for (let y = 0; y < h; y++) {
        const sy = flip ? h - 1 - y : y, so = sy * stride, o = y * w;
        if (kind === "pal8") for (let x = 0; x < w; x++) planes[0][o + x] = palette[u8[so + x]];
        else if (kind === "y8") for (let x = 0; x < w; x++) planes[0][o + x] = u8[so + x];
        else if (kind === "y16") for (let x = 0; x < w; x++) planes[0][o + x] = d.getUint16(so + 2 * x, true);
        else if (kind === "bgr") { const bp = strf.bits / 8; for (let x = 0; x < w; x++) { planes[2][o + x] = u8[so + x * bp]; planes[1][o + x] = u8[so + x * bp + 1]; planes[0][o + x] = u8[so + x * bp + 2]; } }
        else if (kind === "yuy2") for (let x = 0; x < w; x++) planes[0][o + x] = u8[so + 2 * x];
        else if (kind === "uyvy") for (let x = 0; x < w; x++) planes[0][o + x] = u8[so + 2 * x + 1];
      }
      return { hdr: { ...hdr }, w, h, planes, source: { format: "AVI", frame: i, count: frames.length, name } };
    },
  };
}

// 采集软件写在视频旁边的设置记录（SharpCap / ASICap 的 .txt、FireCapture 的 .txt 日志）→ FITS 关键字
// 只解析常见字段：相机、曝光、增益、温度、拜耳排列（仅当记录表明是 RAW 拜耳数据时）
export function parseCaptureLog(text) {
  const hdr = {};
  if (typeof text !== "string") return hdr;
  const kv = {};
  for (const line of text.split(/\r?\n/)) {
    const m = line.match(/^\s*([^=:]+?)\s*[=:]\s*(.+?)\s*$/);
    if (m) kv[m[1].toLowerCase()] = m[2];
  }
  const cam = text.match(/^\s*\[([^\]]+)\]/m)?.[1] || kv.camera;
  if (cam) hdr.INSTRUME = cam.trim();
  const exp = kv.exposure || kv.shutter;
  if (exp) {
    const m = exp.match(/([\d.]+)\s*(ms|us|µs|s|sec)?/i);
    if (m) hdr.EXPTIME = +m[1] * ({ ms: 1e-3, us: 1e-6, "µs": 1e-6 }[(m[2] || "s").toLowerCase()] || 1);
  }
  if (kv.gain && /^-?[\d.]+/.test(kv.gain)) hdr.GAIN = parseFloat(kv.gain);
  const temp = kv.temperature || kv["sensor temperature"];
  if (temp && /^-?[\d.]+/.test(temp)) hdr["CCD-TEMP"] = parseFloat(temp);
  const fmt = (kv["colour format"] || kv["color format"] || kv["colorspace"] || "").toUpperCase();
  const pat = (kv["debayer type"] || kv["bayer pattern"] || "").toUpperCase().trim();
  if (/RAW|BAYER/.test(fmt) && /^(RGGB|BGGR|GRBG|GBRG)$/.test(pat)) hdr.BAYERPAT = pat;
  return hdr;
}

// opts.sidecar：采集记录文本（可选），用来补充 hdr（曝光、增益、拜耳排列等）
export async function decodeVideo(name, src, opts = {}) {
  const r = await makeReader(src);
  const head = new Uint8Array(await r.read(0, 16));
  let v;
  if (ascii(head, 0, 14) === "LUCAM-RECORDER") v = await openSer(r, name);
  else if (ascii(head, 0, 4) === "RIFF" && ascii(head, 8, 12) === "AVI ") v = await openAvi(r, name);
  else { await r.close?.(); fail("不是可识别的视频文件（支持 SER 与未压缩 AVI）"); }
  v.close = async () => { await r.close?.(); }; // Node 下关闭文件句柄；浏览器 File 无需关闭
  const extra = parseCaptureLog(opts.sidecar);
  if (Object.keys(extra).length) {
    // 文件自身的信息优先；彩色 RGB 视频不加拜耳排列
    for (const [k, val] of Object.entries(extra)) if (!(k in v.hdr) && !(k === "BAYERPAT" && v.source.kind === "bgr")) v.hdr[k] = val;
    const frame = v.frame;
    v.frame = async (i) => {
      const fr = await frame(i);
      for (const k of Object.keys(extra)) if (k in v.hdr && !(k in fr.hdr)) fr.hdr[k] = v.hdr[k];
      if (fr.hdr.BAYERPAT && fr.planes.length === 1) fr.bayer = fr.hdr.BAYERPAT;
      return fr;
    };
    v.source.sidecar = extra;
  }
  return v;
}
