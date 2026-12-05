// 测试用文件加载：模拟浏览器 File，支持 load(item, start?, end?) 字节区间读取（不传区间返回整个文件）
import fs from "node:fs";
import path from "node:path";

export const FITS_RE = /\.(fits?|fts)$/i;

export function listFits(root) {
  const files = [];
  (function walk(d) {
    for (const e of fs.readdirSync(d, { withFileTypes: true })) {
      const p = path.join(d, e.name);
      let st;
      try { st = fs.statSync(p); } catch { continue; } // 断开的符号链接
      if (st.isDirectory()) walk(p);
      else if (FITS_RE.test(e.name)) files.push(p);
    }
  })(root);
  return files.sort();
}

export function readRange(p, start = 0, end) {
  const size = fs.statSync(p).size;
  if (end == null || end > size) end = size;
  if (start < 0) start = 0;
  const n = Math.max(0, end - start);
  const buf = Buffer.alloc(n);
  if (n) {
    const fd = fs.openSync(p, "r");
    try { fs.readSync(fd, buf, 0, n, start); } finally { fs.closeSync(fd); }
  }
  return buf.buffer.slice(buf.byteOffset, buf.byteOffset + buf.byteLength);
}

// 统计调用次数和读取字节数，便于检查内核有没有用区间读取省内存
export function makeLoad(stats = { calls: 0, ranged: 0, bytes: 0 }) {
  const load = async (it, start, end) => {
    const ab = readRange(it.path, start ?? 0, end);
    stats.calls++; if (start != null || end != null) stats.ranged++;
    stats.bytes += ab.byteLength;
    return ab;
  };
  load.stats = stats;
  return load;
}

// 用内核的 classify 分组；item 同时带 path（node）和 size，name 为文件名
export function groupFiles(files, core, root) {
  const groups = { lights: [], darks: [], flats: [], biases: [] };
  const KEY = { light: "lights", dark: "darks", flat: "flats", bias: "biases" };
  for (const p of files) {
    let hdr = {};
    try { hdr = core.parseHeader(readRange(p, 0, 2880 * 6)).hdr; } catch {}
    const rel = root ? path.relative(root, p) : path.basename(p);
    const t = core.classify(rel, hdr);
    const k = KEY[t] || "lights";
    groups[k].push({ name: path.basename(p), path: p, size: fs.statSync(p).size, relPath: rel });
  }
  for (const k in groups) groups[k].sort((a, b) => a.name.localeCompare(b.name));
  return groups;
}
