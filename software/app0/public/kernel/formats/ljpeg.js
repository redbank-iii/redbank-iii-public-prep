// 无损 JPEG（ITU T.81 Annex H，SOF3）解码器，自研。用于 DNG（压缩方式 7）。
// 返回 { w, h, nc, data: Uint16Array(h * w * nc) }（分量交织）。
import { fail } from "./util.js";

function buildHuff(counts, symbols) {
  // 查表：16 位前缀 → (长度 << 8 | 符号)。表大小 64K，足够快且简单
  const lut = new Uint32Array(1 << 16);
  let code = 0, k = 0;
  for (let len = 1; len <= 16; len++) {
    for (let i = 0; i < counts[len - 1]; i++) {
      const sym = symbols[k++];
      const shift = 16 - len;
      const start = code << shift, end = (code + 1) << shift;
      for (let j = start; j < end; j++) lut[j] = (len << 8) | sym;
      code++;
    }
    code <<= 1;
  }
  return lut;
}

export function decodeLJpeg(u8) {
  let p = 0;
  if (u8[0] !== 0xff || u8[1] !== 0xd8) fail("无损 JPEG 数据损坏（缺少 SOI）");
  p = 2;
  const huff = [];
  let frame = null, scan = null, restart = 0;
  while (p < u8.length) {
    if (u8[p] !== 0xff) { p++; continue; }
    const m = u8[p + 1];
    p += 2;
    if (m === 0xd8 || (m >= 0xd0 && m <= 0xd7) || m === 0x01 || m === 0xff) { if (m === 0xff) p--; continue; }
    if (m === 0xd9) break;
    const len = (u8[p] << 8) | u8[p + 1];
    const seg = u8.subarray(p + 2, p + len);
    if (m === 0xc4) {
      let q = 0;
      while (q < seg.length) {
        const id = seg[q] & 15;
        const counts = seg.subarray(q + 1, q + 17);
        let n = 0; for (const c of counts) n += c;
        huff[id] = buildHuff(counts, seg.subarray(q + 17, q + 17 + n));
        q += 17 + n;
      }
    } else if (m === 0xc3) {
      const nc = seg[5];
      frame = { prec: seg[0], h: (seg[1] << 8) | seg[2], w: (seg[3] << 8) | seg[4], nc, comps: [] };
      for (let i = 0; i < nc; i++) frame.comps.push({ id: seg[6 + i * 3], hs: seg[7 + i * 3] >> 4, vs: seg[7 + i * 3] & 15 });
    } else if (m === 0xc0 || m === 0xc1 || m === 0xc2) {
      fail("这是有损 JPEG，不是无损原始数据");
    } else if (m === 0xdd) {
      restart = (seg[0] << 8) | seg[1];
    } else if (m === 0xda) {
      const ns = seg[0];
      const tables = [];
      for (let i = 0; i < ns; i++) {
        const cid = seg[1 + i * 2];
        const ci = frame.comps.findIndex((c) => c.id === cid);
        tables[ci < 0 ? i : ci] = seg[2 + i * 2] >> 4;
      }
      scan = { pred: seg[1 + ns * 2], pt: seg[3 + ns * 2] & 15, tables, start: p + len };
      break;
    }
    p += len;
  }
  if (!frame || !scan) fail("无损 JPEG 数据不完整");
  for (const c of frame.comps) if (c.hs !== 1 || c.vs !== 1) fail("不支持带子采样的无损 JPEG");
  const { w, h, nc, prec } = frame;
  const out = new Uint16Array(w * h * nc);
  const luts = scan.tables.map((t) => huff[t]);
  if (luts.some((l) => !l)) fail("无损 JPEG 缺少霍夫曼表");
  const pred = scan.pred, pt = scan.pt;
  // 比特读取（跳过 0xFF00 填充；遇到标记时补零）
  let pos = scan.start, bitBuf = 0, bitCnt = 0;
  const fill = () => {
    while (bitCnt <= 24) {
      let b = 0;
      if (pos < u8.length) {
        b = u8[pos];
        if (b === 0xff) {
          const nx = u8[pos + 1];
          if (nx === 0) { pos += 2; }
          else { b = 0; } // 标记：不前进，补零
        } else pos++;
      }
      bitBuf = (bitBuf << 8) | b;
      bitCnt += 8;
    }
  };
  const getBits = (n) => {
    if (n === 0) return 0;
    if (bitCnt < n) fill();
    const v = (bitBuf >>> (bitCnt - n)) & ((1 << n) - 1);
    bitCnt -= n;
    return v;
  };
  const decodeDiff = (lut) => {
    if (bitCnt < 16) fill();
    const e = lut[(bitBuf >>> (bitCnt - 16)) & 0xffff];
    const len = e >> 8;
    if (!len) fail("无损 JPEG 数据损坏（霍夫曼码无效）");
    bitCnt -= len;
    const s = e & 255;
    if (s === 0) return 0;
    if (s === 16) return 32768;
    let v = getBits(s);
    if (v < 1 << (s - 1)) v -= (1 << s) - 1;
    return v;
  };
  const resync = () => {
    // 对齐到字节并跳过 RSTn 标记
    bitCnt = 0; bitBuf = 0;
    while (pos < u8.length - 1 && !(u8[pos] === 0xff && u8[pos + 1] >= 0xd0 && u8[pos + 1] <= 0xd7)) pos++;
    pos += 2;
  };
  const init = 1 << (prec - pt - 1);
  const rowLen = w * nc;
  let mcuCount = 0;
  let firstRowOfInterval = true;
  for (let y = 0; y < h; y++) {
    const o = y * rowLen;
    for (let x = 0; x < w; x++) {
      if (restart && mcuCount && mcuCount % restart === 0 && x === 0) { resync(); firstRowOfInterval = true; }
      for (let c = 0; c < nc; c++) {
        const i = o + x * nc + c;
        let P;
        if (x === 0 && (y === 0 || firstRowOfInterval)) P = init;
        else if (y === 0 || firstRowOfInterval) P = out[i - nc];
        else if (x === 0) P = out[i - rowLen];
        else {
          const Ra = out[i - nc], Rb = out[i - rowLen], Rc = out[i - rowLen - nc];
          switch (pred) {
            case 1: P = Ra; break;
            case 2: P = Rb; break;
            case 3: P = Rc; break;
            case 4: P = Ra + Rb - Rc; break;
            case 5: P = Ra + ((Rb - Rc) >> 1); break;
            case 6: P = Rb + ((Ra - Rc) >> 1); break;
            case 7: P = (Ra + Rb) >> 1; break;
            default: P = Ra;
          }
        }
        out[i] = (P + decodeDiff(luts[c])) & 0xffff;
      }
      mcuCount++;
    }
    firstRowOfInterval = false;
  }
  if (pt) for (let i = 0; i < out.length; i++) out[i] <<= pt;
  return { w, h, nc, data: out };
}
