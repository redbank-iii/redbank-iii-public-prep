// 处理 Worker：接收 { groups, opts } 跑完整流程；{ type:"cancel" } 取消；{ type:"render", opts } 用上次的线性结果只重做后期。
// 消息协议见 docs/PROTOCOL.md
import { runPipeline, renderLinear, writeFITS, friendlyError, prepareGroups } from "./core.js";

let ctrl = null;
let last = null; // { linear, w, h, base, filter }

const post = (m, tr) => self.postMessage(m, tr || []);

function packDone(r, extra = {}) {
  const fits = writeFITS(r.linear, r.w, r.h);
  const tr = [r.rgba.buffer, fits.buffer];
  if (r.previewRaw?.rgba) tr.push(r.previewRaw.rgba.buffer);
  return [{
    type: "done", w: r.w, h: r.h, rgba: r.rgba, fits, report: r.report, refName: r.refName, object: r.object,
    history: r.history, timings: r.timings, previewRaw: r.previewRaw || null, crop: r.crop, kernel: r.kernel, ...extra,
  }, tr];
}

self.onmessage = async (e) => {
  const m = e.data || {};
  if (m.type === "cancel") { ctrl?.abort(); return; }
  ctrl = new AbortController();
  const signal = ctrl.signal;
  const opts = { ...(m.opts || {}) };
  opts.onStage = (s) => post({ type: "stage", name: s.name, label: s.label, preview: s.preview }, s.preview ? [s.preview.rgba.buffer] : []);
  // 时域输出（可选）：逐帧 L1 帧、分段叠加，各自以 FITS 字节流发出（Transferable）
  if (opts.exportFrames) opts.onFrame = (f) => {
    const fits = writeFITS(f.planes, f.w, f.h);
    post({ type: "frame", index: f.index, name: f.name, kind: f.kind, w: f.w, h: f.h, time: f.time, T: f.T, quality: f.quality, fits }, [fits.buffer]);
  };
  if (opts.segments) opts.onSegment = (sg) => {
    const fits = writeFITS(sg.linear, sg.w, sg.h);
    post({ type: "segment", index: sg.index, n: sg.n, frames: sg.frames, start: sg.start, mid: sg.mid, weightedMid: sg.weightedMid, end: sg.end, mjdMid: sg.mjdMid, w: sg.w, h: sg.h, fits }, [fits.buffer]);
  };
  const log = (msg) => post({ type: "log", msg });
  const progress = (frac, msg, stage) => post({ type: "progress", frac, msg, stage });
  try {
    if (m.type === "render") {
      if (!last) throw new Error("还没有可重新出片的叠加结果，请先完整处理一次。");
      const t0 = Date.now();
      const history = last.base.history.slice(0, last.base.nStackHistory);
      const timings = {};
      let ts = Date.now();
      const r = await renderLinear(last.linear, last.w, last.h, opts, {
        filter: last.filter, log, progress: (f, msg) => progress(f, msg, "finish"), onStage: opts.onStage, history,
        check: () => { if (signal.aborted) { const er = new Error("已取消"); er.name = "AbortError"; throw er; } },
        stageDone: (n) => { timings[n] = (Date.now() - ts) / 1000; ts = Date.now(); },
      });
      timings.total = (Date.now() - t0) / 1000;
      const linear = last.linear;
      const res = { ...last.base, rgba: r.rgba, linear, history, timings };
      linear.meta = { ...linear.meta, history };
      const [msg, tr] = packDone(res, { rerender: true });
      progress(1, "完成", "finish");
      post(msg, tr);
      return;
    }
    const groups = await prepareGroups(m.groups, null, { log, progress, signal }); // 相机 RAW / TIFF / XISF / .fz → 内存 FITS
    const r = await runPipeline(groups, null, opts, log, progress, signal);
    // 保留线性结果，供"只重做后期"使用（不转移 linear 的缓冲区）
    last = {
      linear: r.linear, w: r.w, h: r.h, filter: r.filter || "",
      base: { w: r.w, h: r.h, report: r.report, refName: r.refName, object: r.object, previewRaw: null, crop: r.crop, kernel: r.kernel, history: r.history, nStackHistory: r.nStackHistory ?? r.history.length },
    };
    const [msg, tr] = packDone(r);
    post(msg, tr);
  } catch (err) {
    const f = friendlyError(err);
    post({ type: "error", code: f.code, msg: f.msg });
  }
};
