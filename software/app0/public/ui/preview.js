// 把内核给的预览（previewRaw / 阶段预览 {w,h,rgba}）画成 canvas。
// 注意：处理前/后对比只用内核的 previewRaw（已与成片对齐、裁边、翻转一致），界面不自己从原始文件猜。

// 把 {w,h,rgba} / ImageData / canvas 统一成一个 canvas，并拉伸到目标尺寸
export function toCanvas(src, W, H) {
  const cv = document.createElement("canvas");
  cv.width = W; cv.height = H;
  const ctx = cv.getContext("2d");
  if (!src) return null;
  let img = src;
  if (!(src instanceof HTMLCanvasElement) && !(src instanceof HTMLImageElement) && !(typeof ImageBitmap !== "undefined" && src instanceof ImageBitmap)) {
    const w = src.w ?? src.width, h = src.h ?? src.height;
    let data = src.rgba ?? src.data;
    if (!w || !h || !data) return null;
    data = data instanceof Uint8ClampedArray ? data : new Uint8ClampedArray(data.buffer ?? data, data.byteOffset ?? 0, w * h * 4);
    const tmp = document.createElement("canvas");
    tmp.width = w; tmp.height = h;
    tmp.getContext("2d").putImageData(new ImageData(data, w, h), 0, 0);
    img = tmp;
  }
  ctx.imageSmoothingQuality = "high";
  ctx.drawImage(img, 0, 0, W, H);
  return cv;
}

