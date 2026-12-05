// DNG（自研）：TIFF 结构 + CFA 标签；支持无压缩、无损 JPEG（7）、Deflate（8）。
// 输出可见区域（ActiveArea）的原始 CFA 数据，黑/白电平、线性化表照 DNG 规范读出；不做任何处理。
import { fail, bayerString } from "./util.js";
import { parseTiff, first, readImage, tiffMeta } from "./tiff.js";
import { decodeLJpeg } from "./ljpeg.js";

export function isDng(t) { return t.ifds[0]?.has(50706); }

function findRaw(t) {
  const all = [];
  const walk = (d) => { all.push(d); d.sub.forEach(walk); };
  t.ifds.forEach(walk);
  return all.find((d) => first(d, 254, 0) === 0 && [32803, 34892].includes(first(d, 262))) ||
    all.find((d) => [32803, 34892].includes(first(d, 262)));
}

export async function decodeDng(buf) {
  const t = parseTiff(buf);
  if (!isDng(t)) fail("不是 DNG 文件");
  const ifd0 = t.ifds[0];
  const raw = findRaw(t);
  if (!raw) fail("这个 DNG 里没有原始图像数据");
  const comp = first(raw, 259, 1);
  if (comp === 34892) fail("这个 DNG 是有损压缩的（Lossy DNG），不是原始数据。请在相机或转换软件里选择无损 DNG。");
  const photometric = first(raw, 262);
  const img = await readImage(t, raw, {
    jpeg: ({ w, h, spp, tw, th, offs, cnts }) => {
      const planes = Array.from({ length: spp }, () => new Float32Array(w * h));
      const across = Math.ceil(w / tw);
      for (let k = 0; k < offs.length; k++) {
        const tx = (k % across) * tw, ty = Math.floor(k / across) * th;
        const j = decodeLJpeg(t.u8.subarray(offs[k], offs[k] + cnts[k]));
        // 无损 JPEG 的 (宽 × 分量) 按行展开即为瓦片的 (tw × spp) 样本
        const rowS = j.w * j.nc, tileW = rowS / spp;
        const ww = Math.min(tileW, w - tx), hh = Math.min(j.h, h - ty);
        for (let y = 0; y < hh; y++) {
          const o = (ty + y) * w + tx, s = y * rowS;
          if (spp === 1) for (let x = 0; x < ww; x++) planes[0][o + x] = j.data[s + x];
          else for (let x = 0; x < ww; x++) for (let c = 0; c < spp; c++) planes[c][o + x] = j.data[s + x * spp + c];
        }
      }
      return { w, h, spp, bps: first(raw, 258), fmt: 1, planes };
    },
  });
  const W0 = img.w;
  // 线性化表
  const lin = raw.get(50712);
  if (Array.isArray(lin) && lin.length > 1) {
    const L = lin, n = L.length - 1;
    for (const p of img.planes) for (let i = 0; i < p.length; i++) p[i] = L[Math.min(n, p[i] | 0)];
  }
  // 可见区域
  const aa = raw.get(50829) || [0, 0, img.h, img.w];
  const [top, left, bottom, right] = aa;
  const w = right - left, h = bottom - top;
  const planes = img.planes.map((p) => {
    const o = new Float32Array(w * h);
    for (let y = 0; y < h; y++) o.set(p.subarray((y + top) * W0 + left, (y + top) * W0 + left + w), y * w);
    return o;
  });
  // CFA
  let bayer = null, xtrans = null;
  if (photometric === 32803) {
    const dim = raw.get(33421) || [2, 2];
    const pat = raw.get(33422);
    const pc = raw.get(50710) || [0, 1, 2];
    if (!pat) fail("DNG 缺少 CFA 图样");
    const arr = Array.isArray(pat) ? pat : Array.from(t.u8.subarray(pat.offset, pat.offset + pat.length));
    const col = arr.map((c) => pc[c] ?? c);
    if (col.some((c) => c > 2)) fail("这个 DNG 的滤色阵列不是 RGB，暂不支持。");
    if (dim[0] === 2 && dim[1] === 2) bayer = bayerString(col);
    else if (dim[0] === 6 && dim[1] === 6) xtrans = Array.from({ length: 6 }, (_, r) => col.slice(r * 6, r * 6 + 6).map((c) => "RGB"[c]).join(""));
    else fail(`不支持 ${dim[0]}×${dim[1]} 的滤色阵列`);
  }
  // 黑/白电平（BlackLevel 按 BlackLevelRepeatDim 重复，另加逐行/逐列偏移）
  const spp = img.spp;
  const bdim = raw.get(50713) || [1, 1];
  const bl = [].concat(raw.get(50714) || [0]);
  const dH = raw.get(50715), dV = raw.get(50716);
  const per = xtrans ? 6 : bayer ? 2 : 1;
  const blackCell = [];
  for (let r = 0; r < per; r++) for (let c = 0; c < per; c++) blackCell.push(bl[((r % bdim[0]) * bdim[1] + (c % bdim[1])) * spp] ?? bl[0]);
  const mean = (a) => (a && a.length ? a.reduce((s, v) => s + v, 0) / a.length : 0);
  const blMean = mean(blackCell) + mean(dH) + mean(dV);
  const white = [].concat(raw.get(50717) || [2 ** first(raw, 258, 16) - 1]);
  const meta = tiffMeta(ifd0, ifd0.exif);
  const hdr = {
    ...meta,
    INSTRUME: meta.INSTRUME || first(ifd0, 50708, "") || undefined,
    ROWORDER: "TOP-DOWN",
    BLKLEVEL: Math.round(blMean * 100) / 100,
    SATURATE: white[0],
  };
  if (bayer) Object.assign(hdr, { BAYERPAT: bayer, XBAYROFF: 0, YBAYROFF: 0 });
  for (const k in hdr) if (hdr[k] === undefined || hdr[k] === "") delete hdr[k];
  const orient = first(ifd0, 274, 1);
  const out = {
    hdr, w, h, planes: photometric === 34892 ? planes.slice(0, 3) : [planes[0]],
    source: {
      format: "DNG", decoder: "0hao-app dng.js", compression: comp, dngVersion: (ifd0.get(50706) || []).join("."),
      make: first(ifd0, 271, ""), model: first(ifd0, 272, ""), uniqueModel: first(ifd0, 50708, ""),
      lens: hdr.LENS || "", black: blackCell, blackDeltaH: !!dH, blackDeltaV: !!dV, white: white[0],
      activeArea: aa, rawSize: [W0, img.h], cfa: xtrans ? "X-Trans" : bayer || "linear",
      orientation: { tiff: orient, rotateCW: { 1: 0, 3: 180, 6: 90, 8: 270 }[orient] ?? 0 },
      privateFields: ["gps"],
    },
  };
  if (orient === 6 || orient === 8 || orient === 3) hdr.CAMROT = out.source.orientation.rotateCW;
  if (bayer) out.bayer = bayer;
  if (xtrans) out.xtrans = xtrans;
  return out;
}
