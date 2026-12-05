// 任务池：浏览器里用嵌套 Worker，node 里用 worker_threads；不可用时退化为当前线程顺序执行。
// 结果与线程数无关（每个任务独立、合并顺序固定），保证逐位一致。
import { TASKS } from "./tasks.js";
import { abortError } from "./stack.js";

const isNode = typeof process !== "undefined" && !!process.versions?.node && typeof window === "undefined" && typeof self === "undefined";

export function defaultThreads() {
  const nav = typeof navigator !== "undefined" ? navigator : {};
  const hc = nav.hardwareConcurrency || 4;
  let n = Math.max(1, Math.min(hc - 1, 8));
  // 每个线程约需 250 MB；内存小的设备少开线程（deviceMemory 仅 Chromium 提供，单位 GB，最大报 8）
  if (nav.deviceMemory) n = Math.max(1, Math.min(n, Math.floor((nav.deviceMemory * 1024 * 0.5) / 250)));
  return n;
}

// 内联池：在当前线程执行
function inlinePool(load, signal) {
  const ctx = {};
  return {
    size: 1, inline: true,
    async init(args) { await TASKS.init(ctx, args); },
    async broadcast(task, args) { await TASKS[task](ctx, args); },
    async run(task, args) {
      if (signal?.aborted) throw abortError();
      return TASKS[task](ctx, args, load, signal);
    },
    close() {},
  };
}

async function spawn() {
  const url = new URL("./task-worker.js", import.meta.url);
  if (isNode) {
    const { Worker } = await import("node:worker_threads");
    const w = new Worker(url);
    return {
      post: (m) => w.postMessage(m),
      on: (fn) => { w.on("message", fn); w.on("error", (e) => fn({ id: -1, ok: false, error: e.message })); },
      kill: () => w.terminate(),
      unref: () => w.unref?.(),
    };
  }
  const w = new Worker(url, { type: "module" });
  return {
    post: (m) => w.postMessage(m),
    on: (fn) => { w.onmessage = (e) => fn(e.data); w.onerror = (e) => { e.preventDefault?.(); fn({ id: -1, ok: false, error: e.message || "子线程启动失败" }); }; },
    kill: () => w.terminate(),
  };
}

export async function createPool({ threads, load, items, signal, log = () => {} }) {
  const canSpawn = isNode || typeof Worker !== "undefined";
  const loadable = items.every((it) => it.file || it.path);
  if (!threads || threads <= 1 || !canSpawn || !loadable) return inlinePool(load, signal);
  let workers;
  try {
    workers = await Promise.all(Array.from({ length: threads }, spawn));
  } catch (e) {
    log("无法启动并行线程，改为单线程处理（会慢一些）");
    return inlinePool(load, signal);
  }
  let seq = 0;
  const pending = new Map();
  const idle = [], queue = [];
  workers.forEach((w, wi) => {
    w.on((m) => {
      if (m.id === -1) { for (const [, p] of pending) if (p.wi === wi) p.reject(new Error(m.error)); return; }
      const p = pending.get(m.id);
      if (!p) return;
      pending.delete(m.id);
      if (!p.broadcast) { idle.push(wi); pump(); }
      if (m.ok) p.resolve(m.result); else p.reject(new Error(m.error));
    });
    idle.push(wi);
  });
  function pump() {
    while (idle.length && queue.length) {
      const wi = idle.shift(), job = queue.shift();
      const id = ++seq;
      pending.set(id, { ...job, wi });
      workers[wi].post({ id, task: job.task, args: job.args });
    }
  }
  let closed = false;
  const close = () => {
    if (closed) return;
    closed = true;
    for (const w of workers) w.kill();
    for (const [, p] of pending) p.reject(abortError());
    for (const j of queue) j.reject(abortError());
    pending.clear(); queue.length = 0;
  };
  signal?.addEventListener?.("abort", close);
  return {
    size: threads, inline: false,
    // 广播初始化（每个线程一份上下文）
    async init(args) { return this.broadcast("init", args); },
    async broadcast(task, args) {
      await Promise.all(workers.map((w, wi) => new Promise((resolve, reject) => {
        const id = ++seq;
        pending.set(id, { resolve, reject, wi, broadcast: true });
        w.post({ id, task, args });
      })));
    },
    run(task, args) {
      if (closed || signal?.aborted) return Promise.reject(abortError());
      return new Promise((resolve, reject) => { queue.push({ task, args, resolve, reject }); pump(); });
    },
    close,
  };
}
