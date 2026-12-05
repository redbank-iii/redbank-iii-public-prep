// 格式解码公用工具：字节读取、解压（浏览器/Node 自带的 DecompressionStream）、数据源抽象。

export class FormatError extends Error {
  constructor(msg) { super(msg); this.name = "UserError"; } // 与 pipeline 的 UserError 同名，friendlyError 会当作数据问题给出原文
}
export const fail = (msg) => { throw new FormatError(msg); };

export const ascii = (u8, a, b) => {
  let s = "";
  for (let i = a; i < b && i < u8.length; i++) s += String.fromCharCode(u8[i]);
  return s;
};

export const extOf = (name) => (String(name || "").toLowerCase().match(/\.([a-z0-9]+)$/) || [])[1] || "";

// zlib / gzip / raw deflate 解压。fmt: "deflate"（zlib 头）| "gzip" | "deflate-raw"
export async function inflate(u8, fmt = "deflate") {
  if (typeof DecompressionStream === "undefined") fail("这个浏览器不支持解压缩（DecompressionStream），请换用最新版 Chrome / Edge / Safari / Firefox。");
  const ds = new DecompressionStream(fmt);
  const w = ds.writable.getWriter();
  w.write(u8).catch(() => {});
  w.close().catch(() => {});
  const chunks = [];
  let n = 0;
  const r = ds.readable.getReader();
  for (;;) {
    const { done, value } = await r.read();
    if (done) break;
    chunks.push(value); n += value.length;
  }
  if (chunks.length === 1) return chunks[0];
  const out = new Uint8Array(n);
  let o = 0;
  for (const c of chunks) { out.set(c, o); o += c.length; }
  return out;
}

// 数据源 → { size, read(start, end) → Promise<ArrayBuffer> }
// 支持 ArrayBuffer / TypedArray / Blob / File / { file } / { path }（Node）/ 已有 reader
export async function makeReader(src) {
  if (!src) fail("没有可读取的文件");
  if (typeof src.read === "function" && typeof src.size === "number") return src;
  if (src instanceof ArrayBuffer || ArrayBuffer.isView(src)) {
    const u8 = src instanceof ArrayBuffer ? new Uint8Array(src) : new Uint8Array(src.buffer, src.byteOffset, src.byteLength);
    return { size: u8.length, read: async (a, b) => u8.slice(a, Math.min(b, u8.length)).buffer };
  }
  const blob = typeof Blob !== "undefined" && src instanceof Blob ? src : src.file;
  if (blob) return { size: blob.size, read: (a, b) => blob.slice(a, b).arrayBuffer() };
  if (src.path) {
    const fsp = await import("node:fs/promises");
    const fh = await fsp.open(src.path, "r");
    const size = (await fh.stat()).size;
    return {
      size,
      async read(a, b) {
        b = Math.min(b, size);
        const buf = new Uint8Array(Math.max(0, b - a));
        let off = 0;
        while (off < buf.length) {
          const { bytesRead } = await fh.read(buf, off, buf.length - off, a + off);
          if (!bytesRead) break;
          off += bytesRead;
        }
        return buf.buffer.slice(0, off);
      },
      close: () => fh.close(),
    };
  }
  fail("无法读取这个文件对象");
}

// 字节序重排（XISF "+sh" 与 fpack GZIP_2）：in 为按字节平面分组的数据
export function unshuffle(u8, itemSize) {
  if (itemSize <= 1) return u8;
  const n = Math.floor(u8.length / itemSize), out = new Uint8Array(u8.length);
  for (let j = 0; j < itemSize; j++) {
    const base = j * n;
    for (let i = 0; i < n; i++) out[i * itemSize + j] = u8[base + i];
  }
  out.set(u8.subarray(n * itemSize), n * itemSize);
  return out;
}

// 把 Date/毫秒 转成 FITS DATE-OBS 字符串（UTC，ISO 8601，无时区后缀）
export function isoDate(ms) {
  if (!Number.isFinite(ms) || ms <= 0) return undefined;
  return new Date(ms).toISOString().replace("Z", "");
}

// CFA 颜色索引（0=R 1=G 2=B）2×2 → "RGGB" 之类
export function bayerString(c2x2) {
  const L = "RGB";
  return c2x2.map((c) => L[c] ?? "?").join("");
}
