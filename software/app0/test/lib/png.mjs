// 极简 PNG 编解码（8 位、非隔行；解码支持灰度/RGB/RGBA/灰度+α），零依赖
import zlib from "node:zlib";
import fs from "node:fs";
import { execFileSync } from "node:child_process";

const crcT = Array.from({ length: 256 }, (_, n) => { let c = n; for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1; return c >>> 0; });
const crc = (b) => { let c = 0xffffffff; for (const x of b) c = crcT[(c ^ x) & 255] ^ (c >>> 8); return (c ^ 0xffffffff) >>> 0; };

// rgba: Uint8Array 长度 w*h*4
export function encodePNG(w, h, rgba) {
  const chunk = (t, d) => { const l = Buffer.alloc(4); l.writeUInt32BE(d.length); const td = Buffer.concat([Buffer.from(t), d]); const c = Buffer.alloc(4); c.writeUInt32BE(crc(td)); return Buffer.concat([l, td, c]); };
  const raw = Buffer.alloc((w * 4 + 1) * h);
  const src = Buffer.from(rgba.buffer, rgba.byteOffset, rgba.byteLength);
  for (let y = 0; y < h; y++) { raw[y * (w * 4 + 1)] = 0; src.copy(raw, y * (w * 4 + 1) + 1, y * w * 4, (y + 1) * w * 4); }
  const ihdr = Buffer.alloc(13); ihdr.writeUInt32BE(w, 0); ihdr.writeUInt32BE(h, 4); ihdr[8] = 8; ihdr[9] = 6;
  return Buffer.concat([Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]), chunk("IHDR", ihdr), chunk("IDAT", zlib.deflateSync(raw, { level: 6 })), chunk("IEND", Buffer.alloc(0))]);
}

// 返回 { w, h, rgba: Uint8Array }
export function decodePNG(buf) {
  if (buf.readUInt32BE(0) !== 0x89504e47) throw new Error("不是 PNG");
  let off = 8, w = 0, h = 0, depth = 0, ctype = 0, inter = 0; const idat = [];
  while (off < buf.length) {
    const len = buf.readUInt32BE(off), type = buf.toString("latin1", off + 4, off + 8), d = buf.subarray(off + 8, off + 8 + len);
    if (type === "IHDR") { w = d.readUInt32BE(0); h = d.readUInt32BE(4); depth = d[8]; ctype = d[9]; inter = d[12]; }
    else if (type === "IDAT") idat.push(d);
    else if (type === "IEND") break;
    off += 12 + len;
  }
  if (depth !== 8 || inter) throw new Error(`不支持的 PNG（位深 ${depth}，隔行 ${inter}）`);
  const nc = { 0: 1, 2: 3, 4: 2, 6: 4 }[ctype];
  if (!nc) throw new Error("不支持的 PNG 颜色类型 " + ctype);
  const raw = zlib.inflateSync(Buffer.concat(idat));
  const stride = w * nc, cur = new Uint8Array(stride), prev = new Uint8Array(stride);
  const out = new Uint8Array(w * h * 4);
  for (let y = 0; y < h; y++) {
    const f = raw[y * (stride + 1)], line = raw.subarray(y * (stride + 1) + 1, (y + 1) * (stride + 1));
    for (let i = 0; i < stride; i++) {
      const a = i >= nc ? cur[i - nc] : 0, b = prev[i], c = i >= nc ? prev[i - nc] : 0;
      let v = line[i];
      if (f === 1) v += a; else if (f === 2) v += b; else if (f === 3) v += (a + b) >> 1;
      else if (f === 4) { const p = a + b - c, pa = Math.abs(p - a), pb = Math.abs(p - b), pc = Math.abs(p - c); v += pa <= pb && pa <= pc ? a : pb <= pc ? b : c; }
      cur[i] = v & 255;
    }
    for (let x = 0; x < w; x++) {
      const o = (y * w + x) * 4, s = x * nc;
      if (nc === 1) { out[o] = out[o + 1] = out[o + 2] = cur[s]; out[o + 3] = 255; }
      else if (nc === 2) { out[o] = out[o + 1] = out[o + 2] = cur[s]; out[o + 3] = cur[s + 1]; }
      else { out[o] = cur[s]; out[o + 1] = cur[s + 1]; out[o + 2] = cur[s + 2]; out[o + 3] = nc === 4 ? cur[s + 3] : 255; }
    }
    prev.set(cur);
  }
  return { w, h, rgba: out };
}

// 读任意位图：PNG 直接解；JPG 等用 macOS 自带 sips 转 PNG（缓存到 cacheDir）
export function readImage(p, cacheDir) {
  if (/\.png$/i.test(p)) return decodePNG(fs.readFileSync(p));
  const out = `${cacheDir}/${p.split("/").pop().replace(/\.\w+$/, "")}.sips.png`;
  if (!fs.existsSync(out) || fs.statSync(out).mtimeMs < fs.statSync(p).mtimeMs) {
    fs.mkdirSync(cacheDir, { recursive: true });
    execFileSync("sips", ["-s", "format", "png", p, "--out", out], { stdio: "ignore" });
  }
  return decodePNG(fs.readFileSync(out));
}
