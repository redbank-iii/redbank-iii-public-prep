// HCOMPRESS_1 解压（H 变换 + 四叉树位平面编码），自研。
// 依据：R. L. White, "High-performance compression of astronomical images" (1992)；
//       R. L. White, M. Postman, M. Lattanzi, "Compression of the Guide Star digitised Schmidt plates" (1992)。
// 只实现 SMOOTH=0（fpack 默认）。输出按分块的自然顺序（宽度方向最快）。
import { fail } from "./util.js";

class Bits {
  constructor(u8, pos) { this.u8 = u8; this.pos = pos; this.buf = 0; this.left = 0; }
  start() { this.left = 0; }
  bit() {
    if (!this.left) { this.buf = this.u8[this.pos++] ?? 0; this.left = 8; }
    this.left--;
    return (this.buf >> this.left) & 1;
  }
  nbits(n) { let v = 0; for (let i = 0; i < n; i++) v = (v << 1) | this.bit(); return v; }
  huff() {
    let c = this.nbits(3);
    if (c < 4) return 1 << c;
    c = this.bit() | (c << 1);
    if (c < 13) return { 8: 3, 9: 5, 10: 10, 11: 12, 12: 15 }[c];
    c = this.bit() | (c << 1);
    if (c < 31) return { 26: 6, 27: 7, 28: 9, 29: 11, 30: 13 }[c];
    c = this.bit() | (c << 1);
    return c === 62 ? 0 : 14;
  }
}

function qtreeCopy(a, nx, ny, b, n) {
  const nx2 = (nx + 1) >> 1, ny2 = (ny + 1) >> 1;
  let k = ny2 * (nx2 - 1) + ny2 - 1;
  for (let i = nx2 - 1; i >= 0; i--) {
    let s00 = 2 * (n * i + ny2 - 1);
    for (let j = ny2 - 1; j >= 0; j--) { b[s00] = a[k]; k--; s00 -= 2; }
  }
  let i = 0;
  for (; i < nx - 1; i += 2) {
    let s00 = n * i, s10 = s00 + n, j = 0;
    for (; j < ny - 1; j += 2) {
      const v = b[s00];
      b[s10 + 1] = v & 1; b[s10] = (v >> 1) & 1; b[s00 + 1] = (v >> 2) & 1; b[s00] = (v >> 3) & 1;
      s00 += 2; s10 += 2;
    }
    if (j < ny) { b[s10] = (b[s00] >> 1) & 1; b[s00] = (b[s00] >> 3) & 1; }
  }
  if (i < nx) {
    let s00 = n * i, j = 0;
    for (; j < ny - 1; j += 2) { b[s00 + 1] = (b[s00] >> 2) & 1; b[s00] = (b[s00] >> 3) & 1; s00 += 2; }
    if (j < ny) b[s00] = (b[s00] >> 3) & 1;
  }
}

function qtreeBitins(a, nx, ny, b, off, n, bit) {
  const pv = 1 << bit;
  let k = 0, i = 0;
  for (; i < nx - 1; i += 2) {
    let s00 = off + n * i, s10 = s00 + n, j = 0;
    for (; j < ny - 1; j += 2) {
      const v = a[k++];
      if (v & 1) b[s10 + 1] |= pv; if (v & 2) b[s10] |= pv; if (v & 4) b[s00 + 1] |= pv; if (v & 8) b[s00] |= pv;
      s00 += 2; s10 += 2;
    }
    if (j < ny) { const v = a[k++]; if (v & 2) b[s10] |= pv; if (v & 8) b[s00] |= pv; }
  }
  if (i < nx) {
    let s00 = off + n * i, j = 0;
    for (; j < ny - 1; j += 2) { const v = a[k++]; if (v & 4) b[s00 + 1] |= pv; if (v & 8) b[s00] |= pv; s00 += 2; }
    if (j < ny) { const v = a[k++]; if (v & 8) b[s00] |= pv; }
  }
}

function log2up(nmax) {
  let l = Math.floor(Math.log(nmax) / Math.log(2) + 0.5);
  if (nmax > 1 << l) l++;
  return l;
}

function qtreeDecode(bs, a, off, n, nqx, nqy, nbitplanes) {
  const log2n = log2up(Math.max(nqx, nqy));
  const nqx2 = (nqx + 1) >> 1, nqy2 = (nqy + 1) >> 1;
  const scratch = new Uint8Array(Math.max(4, nqx2 * nqy2 * 4 + 4));
  for (let bit = nbitplanes - 1; bit >= 0; bit--) {
    const b = bs.nbits(4);
    if (b === 0) {
      const cnt = nqx2 * nqy2;
      for (let i = 0; i < cnt; i++) scratch[i] = bs.nbits(4);
      qtreeBitins(scratch, nqx, nqy, a, off, n, bit);
    } else if (b !== 15) fail("HCOMPRESS 数据损坏（四叉树标记无效）");
    else {
      scratch[0] = bs.huff();
      let nx = 1, ny = 1, nfx = nqx, nfy = nqy, c = 1 << log2n;
      for (let k = 1; k < log2n; k++) {
        c >>= 1; nx <<= 1; ny <<= 1;
        if (nfx <= c) nx--; else nfx -= c;
        if (nfy <= c) ny--; else nfy -= c;
        qtreeCopy(scratch, nx, ny, scratch, ny);
        for (let i = nx * ny - 1; i >= 0; i--) if (scratch[i]) scratch[i] = bs.huff();
      }
      qtreeBitins(scratch, nqx, nqy, a, off, n, bit);
    }
  }
}

function unshuffle(a, off, n, n2, tmp) {
  const nhalf = (n + 1) >> 1;
  let pt = 0, p1 = off + n2 * nhalf;
  for (let i = nhalf; i < n; i++) { tmp[pt++] = a[p1]; p1 += n2; }
  let p2 = off + n2 * (nhalf - 1);
  p1 = off + ((n2 * (nhalf - 1)) << 1);
  for (let i = nhalf - 1; i >= 0; i--) { a[p1] = a[p2]; p2 -= n2; p1 -= n2 + n2; }
  pt = 0; p1 = off + n2;
  for (let i = 1; i < n; i += 2) { a[p1] = tmp[pt++]; p1 += n2 + n2; }
}

function hinv(a, nx, ny) {
  const nmax = Math.max(nx, ny);
  const log2n = log2up(nmax);
  const tmp = new Int32Array((nmax + 1) >> 1);
  let shift = 1, bit0 = 1 << (log2n - 1), bit1 = bit0 << 1, bit2 = bit0 << 2;
  let mask0 = -bit0, mask1 = mask0 << 1, mask2 = mask0 << 2;
  let prnd0 = bit0 >> 1, prnd1 = bit1 >> 1, prnd2 = bit2 >> 1;
  let nrnd0 = prnd0 - 1, nrnd1 = prnd1 - 1, nrnd2 = prnd2 - 1;
  a[0] = (a[0] + (a[0] >= 0 ? prnd2 : nrnd2)) & mask2;
  let nxtop = 1, nytop = 1, nxf = nx, nyf = ny, c = 1 << log2n;
  for (let k = log2n - 1; k >= 0; k--) {
    c >>= 1; nxtop <<= 1; nytop <<= 1;
    if (nxf <= c) nxtop--; else nxf -= c;
    if (nyf <= c) nytop--; else nyf -= c;
    if (k === 0) { nrnd0 = 0; shift = 2; }
    for (let i = 0; i < nxtop; i++) unshuffle(a, ny * i, nytop, 1, tmp);
    for (let j = 0; j < nytop; j++) unshuffle(a, j, nxtop, ny, tmp);
    const oddx = nxtop % 2, oddy = nytop % 2;
    let i = 0;
    for (; i < nxtop - oddx; i += 2) {
      let s00 = ny * i, s10 = s00 + ny, j = 0;
      for (; j < nytop - oddy; j += 2) {
        let h0 = a[s00], hx = a[s10], hy = a[s00 + 1], hc = a[s10 + 1];
        hx = (hx + (hx >= 0 ? prnd1 : nrnd1)) & mask1;
        hy = (hy + (hy >= 0 ? prnd1 : nrnd1)) & mask1;
        hc = (hc + (hc >= 0 ? prnd0 : nrnd0)) & mask0;
        const lowbit0 = hc & bit0;
        hx = hx >= 0 ? hx - lowbit0 : hx + lowbit0;
        hy = hy >= 0 ? hy - lowbit0 : hy + lowbit0;
        const lowbit1 = (hc ^ hx ^ hy) & bit1;
        h0 = h0 >= 0 ? h0 + lowbit0 - lowbit1 : h0 + (lowbit0 === 0 ? lowbit1 : lowbit0 - lowbit1);
        a[s10 + 1] = (h0 + hx + hy + hc) >> shift;
        a[s10] = (h0 + hx - hy - hc) >> shift;
        a[s00 + 1] = (h0 - hx + hy - hc) >> shift;
        a[s00] = (h0 - hx - hy + hc) >> shift;
        s00 += 2; s10 += 2;
      }
      if (oddy) {
        let h0 = a[s00], hx = a[s10];
        hx = (hx >= 0 ? hx + prnd1 : hx + nrnd1) & mask1;
        const lowbit1 = hx & bit1;
        h0 = h0 >= 0 ? h0 - lowbit1 : h0 + lowbit1;
        a[s10] = (h0 + hx) >> shift;
        a[s00] = (h0 - hx) >> shift;
      }
    }
    if (oddx) {
      let s00 = ny * i, j = 0;
      for (; j < nytop - oddy; j += 2) {
        let h0 = a[s00], hy = a[s00 + 1];
        hy = (hy >= 0 ? hy + prnd1 : hy + nrnd1) & mask1;
        const lowbit1 = hy & bit1;
        h0 = h0 >= 0 ? h0 - lowbit1 : h0 + lowbit1;
        a[s00 + 1] = (h0 + hy) >> shift;
        a[s00] = (h0 - hy) >> shift;
        s00 += 2;
      }
      if (oddy) a[s00] = a[s00] >> shift;
    }
    bit2 = bit1; bit1 = bit0; bit0 >>= 1;
    mask1 = mask0; mask0 >>= 1;
    prnd1 = prnd0; prnd0 >>= 1;
    nrnd1 = nrnd0; nrnd0 = prnd0 - 1;
  }
}

// 返回 Int32Array（nx 行 × ny 列，ny 方向最快），并核对与分块尺寸 n 一致
export function hdecompress(u8, n) {
  if (u8[0] !== 0xdd || u8[1] !== 0x99) fail("HCOMPRESS 数据损坏（缺少标识）");
  const dv = new DataView(u8.buffer, u8.byteOffset, u8.byteLength);
  const nx = dv.getInt32(2), ny = dv.getInt32(6), scale = dv.getInt32(10);
  const sumall = Number(dv.getBigInt64(14));
  const nb = [u8[22], u8[23], u8[24]];
  if (nx * ny !== n) fail("HCOMPRESS 分块尺寸与表头不一致");
  if (Math.abs(sumall) >= 2 ** 31) fail("HCOMPRESS 分块数值过大（需要 64 位解码），暂不支持。请用 funpack 解压后再导入。");
  const a = new Int32Array(n);
  const bs = new Bits(u8, 25);
  const nx2 = (nx + 1) >> 1, ny2 = (ny + 1) >> 1;
  bs.start();
  qtreeDecode(bs, a, 0, ny, nx2, ny2, nb[0]);
  qtreeDecode(bs, a, ny2, ny, nx2, ny >> 1, nb[1]);
  qtreeDecode(bs, a, ny * nx2, ny, nx >> 1, ny2, nb[1]);
  qtreeDecode(bs, a, ny * nx2 + ny2, ny, nx >> 1, ny >> 1, nb[2]);
  if (bs.nbits(4) !== 0) fail("HCOMPRESS 数据损坏（缺少结束符）");
  bs.start();
  for (let i = 0; i < n; i++) if (a[i] && bs.bit()) a[i] = -a[i];
  a[0] = sumall;
  if (scale > 1) for (let i = 0; i < n; i++) a[i] *= scale;
  hinv(a, nx, ny);
  return a;
}
