// 相机 RAW（CR2/CR3/NEF/ARW/RAF/ORF/RW2/PEF/DNG…）：通过 LibRaw 的 WASM 构建取未去马赛克的 CFA 原始数据。
// LibRaw 是独立的 vendored 文件（public/vendor/libraw/，LGPL-2.1 / CDDL-1.0），这里只在需要时动态加载，
// 可以整体替换成任何导出同样 C 接口（见 vendor/libraw/build/glue.c）的构建。
import { fail, isoDate, bayerString } from "./util.js";

export const LIBRAW_URL = new URL("../../vendor/libraw/libraw.mjs", import.meta.url);
let modP = null;

export function loadLibRaw() {
  if (!modP) {
    modP = import(LIBRAW_URL.href).then((m) => m.default()).catch((e) => {
      modP = null;
      fail("相机 RAW 解码组件（LibRaw）加载失败：" + (e?.message || e) + "。请检查网络后刷新页面重试。");
    });
  }
  return modP;
}

const FLIP_DEG = { 0: 0, 3: 180, 5: 270, 6: 90 }; // LibRaw sizes.flip → 顺时针旋转多少度才是正的

// LibRaw 用 mktime 把 EXIF 的本地时间（无时区）转成时间戳，Emscripten 的 mktime 用的是当前环境的时区，
// 所以按当前时区取回年月日时分秒，得到相机记录的原始"墙上时间"
function wallTime(ts) {
  if (!(ts > 0)) return undefined;
  const d = new Date(ts * 1000);
  return isoDate(Date.UTC(d.getFullYear(), d.getMonth(), d.getDate(), d.getHours(), d.getMinutes(), d.getSeconds()));
}

function dms(a, ref) {
  if (!a || a.every((v) => !v)) return undefined;
  const d = a[0] + a[1] / 60 + a[2] / 3600;
  return /[SW]/.test(ref) ? -d : d;
}

// 返回统一帧结构；format 为扩展名大写（CR2/NEF/…）
export async function decodeRaw(buf, format = "RAW") {
  const M = await loadLibRaw();
  const u8 = buf instanceof Uint8Array ? buf : new Uint8Array(buf);
  const p = M._malloc(u8.length);
  if (!p) fail("内存不够，无法解码这张 RAW。");
  M.HEAPU8.set(u8, p);
  const ep = M._malloc(4);
  let lr = 0;
  try {
    lr = M._lr_open(p, u8.length, ep);
    if (!lr) {
      const code = M.HEAP32[ep >> 2];
      fail(`这张 ${format} 读不出来（LibRaw：${M.UTF8ToString(M._lr_strerror(code))}）。文件可能损坏，或相机型号太新还不被支持。`);
    }
    const I = JSON.parse(M.UTF8ToString(M._lr_info(lr)));
    if (I.layout !== "cfa") {
      fail(I.layout === "color3" || I.layout === "color4"
        ? `这张 ${format} 是相机内已插值的格式（如 sRAW/mRAW 或线性 DNG），没有原始拜耳数据。请在相机里改用完整 RAW 拍摄。`
        : `这张 ${format} 的数据格式不受支持（${I.layout}）。`);
    }
    if (I.colors !== 3 || I.is_foveon) fail(`这台相机（${I.make} ${I.model}）的传感器不是 RGB 拜耳 / X-Trans 结构，暂不支持。`);
    const W = I.width, H = I.height, RW = I.raw_pitch >> 1;
    // 6×6 颜色表（可见区域坐标），3 = 第二个绿 → 1
    const pat = I.pattern.map((c) => (c === 3 ? 1 : c));
    const at = (r, c) => pat[(r % 6) * 6 + (c % 6)];
    const xtrans = I.filters === 9;
    let bayer = null;
    if (!xtrans) {
      for (let r = 0; r < 6; r++) for (let c = 0; c < 6; c++) if (at(r, c) !== at(r & 1, c & 1)) fail(`这台相机（${I.make} ${I.model}）的滤色阵列不是 2×2 拜耳，暂不支持。`);
      bayer = bayerString([at(0, 0), at(0, 1), at(1, 0), at(1, 1)]);
      if (!/^(RGGB|BGGR|GRBG|GBRG)$/.test(bayer)) fail(`这台相机的滤色阵列（${bayer}）不常见，暂不支持。`);
    }
    // 黑电平：black + cblack[颜色] + cblack[6..] 的空间图样（LibRaw 约定）
    const cb = I.cblack, pr = cb[4], pc = cb[5];
    const pattern = I.pattern;
    const blackAt = (r, c) => {
      let b = I.black + cb[pattern[(r % 6) * 6 + (c % 6)]];
      if (pr && pc) b += cb[6 + (r % pr) * pc + (c % pc)];
      return b;
    };
    const per = xtrans ? 6 : 2;
    const bl = [];
    for (let r = 0; r < per; r++) for (let c = 0; c < per; c++) bl.push(blackAt(r, c));
    const uniformPattern = !(pr && pc) || (pr <= per && pc <= per && per % pr === 0 && per % pc === 0);
    const blMean = bl.reduce((a, b) => a + b, 0) / bl.length;
    // 原始数据（可见区域）
    const rp = M._lr_raw(lr) >> 1;
    const heap = M.HEAPU16;
    const plane = new Float32Array(W * H);
    for (let y = 0; y < H; y++) {
      const src = rp + (y + I.top_margin) * RW + I.left_margin;
      plane.set(heap.subarray(src, src + W), y * W);
    }
    const camera = `${I.make} ${I.model}`.trim();
    const deg = FLIP_DEG[I.flip] ?? 0;
    const hdr = {
      INSTRUME: camera,
      EXPTIME: I.shutter > 0 ? +I.shutter.toPrecision(6) : undefined,
      ISOSPEED: I.iso > 0 ? Math.round(I.iso) : undefined,
      // 相机 EXIF 时间为本地时间且不带时区，按本地时间记录，由内核提示用户
      "DATE-LOC": wallTime(I.timestamp),
      BAYERPAT: bayer || undefined,
      XBAYROFF: bayer ? 0 : undefined,
      YBAYROFF: bayer ? 0 : undefined,
      ROWORDER: "TOP-DOWN",
      BLKLEVEL: Math.round(blMean * 100) / 100,
      SATURATE: I.maximum,
      FOCALLEN: I.focal_len > 0 ? +I.focal_len.toPrecision(5) : undefined,
      FOCRATIO: I.aperture > 0 ? +I.aperture.toPrecision(4) : undefined,
      LENS: I.lens || undefined,
      "CCD-TEMP": I.sensor_temp > -273 && I.sensor_temp !== 0 ? I.sensor_temp : undefined,
      CAMROT: deg || undefined,
    };
    for (const k in hdr) if (hdr[k] === undefined) delete hdr[k];
    const xpat = xtrans ? Array.from({ length: 6 }, (_, r) => Array.from({ length: 6 }, (_, c) => "RGB"[at(r, c)]).join("")) : undefined;
    const lat = dms(I.gps.lat, I.gps.latref), lon = dms(I.gps.lon, I.gps.lonref);
    const out = {
      hdr, w: W, h: H, planes: [plane],
      source: {
        format, decoder: "LibRaw " + I.libraw,
        make: I.make, model: I.model, lens: I.lens || "", lensMake: I.lens_make || "",
        iso: I.iso, exptime: I.shutter, fnumber: I.aperture, focalLength: I.focal_len, focal35: I.focal35 || undefined,
        timestamp: wallTime(I.timestamp), timeIsLocal: true, // EXIF 不带时区：这是相机设置的本地时间
        rawSize: [I.raw_width, I.raw_height], margins: { top: I.top_margin, left: I.left_margin },
        black: bl, blackPatternSize: per, blackUniform: uniformPattern, white: I.maximum, dataMaximum: I.data_maximum,
        cfa: xtrans ? "X-Trans" : bayer, camMul: I.cam_mul, preMul: I.pre_mul,
        orientation: { flip: I.flip, rotateCW: deg },
        sensorTemp: I.sensor_temp > -273 ? I.sensor_temp : undefined,
        // 隐私字段：默认不写进任何输出 FITS
        gps: I.gps.parsed && lat !== undefined ? { lat, lon, alt: I.gps.alt * (I.gps.altref ? -1 : 1) } : undefined,
        bodySerial: I.body_serial || undefined, artist: I.artist || undefined,
        privateFields: ["gps", "bodySerial", "artist"],
      },
    };
    if (xtrans) out.xtrans = xpat;
    if (bayer) out.bayer = bayer;
    return out;
  } finally {
    M._free(ep);
    if (lr) M._lr_close(lr);
    M._free(p);
  }
}
