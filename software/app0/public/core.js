// 0号App 处理内核入口：纯函数，无 DOM。浏览器 Worker 和 node 测试共用。
// 实现拆在 kernel/ 下；接口见 docs/PROTOCOL.md。
export { parseHeader, parseFITS, writeFITS, readInfo, readRows, layout, decodeRows } from "./kernel/fits.js";
export { runPipeline, renderLinear, friendlyError, defaultLoad, KERNEL_VERSION } from "./kernel/pipeline.js";
export { detectStars } from "./kernel/stars.js";
export { matchStars } from "./kernel/align.js";
export { decodeFrame, decodeVideo, detectFormat, prepareGroups, frameToFITS, isSupportedName, FRAME_EXTS, VIDEO_EXTS } from "./kernel/formats/index.js";

// ---------- 帧分类 ----------
export function classify(name, hdr) {
  const t = String(hdr?.IMAGETYP ?? hdr?.FRAME ?? hdr?.FRAMETYP ?? "").toLowerCase();
  const s = t || name.toLowerCase();
  if (/bias|offset|zero/.test(s)) return "bias";
  if (/dark/.test(s)) return "dark";
  if (/flat/.test(s)) return "flat";
  return "light";
}
