// 并行子 Worker 入口（浏览器 Worker 与 node worker_threads 通用）
import { TASKS, transferables } from "./tasks.js";

const ctx = {};
const isNode = typeof self === "undefined" && typeof process !== "undefined" && !!process.versions?.node;

let port, fsp = null;
if (isNode) {
  port = (await import("node:worker_threads")).parentPort;
  fsp = await import("node:fs/promises");
} else {
  port = self;
}

const fds = new Map();
async function load(item, start, end) {
  if (item.file) return start === undefined ? item.file.arrayBuffer() : item.file.slice(start, end).arrayBuffer();
  if (item.path && fsp) {
    let fh = fds.get(item.path);
    if (!fh) {
      if (fds.size > 256) { for (const h of fds.values()) await h.close(); fds.clear(); }
      fh = await fsp.open(item.path, "r");
      fds.set(item.path, fh);
    }
    if (start === undefined) { start = 0; end = (await fh.stat()).size; }
    const size = (await fh.stat()).size;
    end = Math.min(end, size);
    const buf = Buffer.alloc(Math.max(0, end - start));
    let off = 0;
    while (off < buf.length) {
      const { bytesRead } = await fh.read(buf, off, buf.length - off, start + off);
      if (!bytesRead) break;
      off += bytesRead;
    }
    return buf.buffer.slice(buf.byteOffset, buf.byteOffset + off);
  }
  throw new Error("子线程无法读取该文件");
}

const onMsg = async (m) => {
  const { id, task, args } = m;
  try {
    const r = await TASKS[task](ctx, args, load);
    port.postMessage({ id, ok: true, result: r }, transferables(r));
  } catch (e) {
    port.postMessage({ id, ok: false, error: e?.message || String(e) });
  }
};
if (isNode) port.on("message", onMsg);
else port.onmessage = (e) => onMsg(e.data);
