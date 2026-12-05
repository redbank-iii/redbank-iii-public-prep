// 自生成样本（TIFF / XISF / fpack / SER / 合成 DNG）对照 astropy、tifffile、xisf 读出的参考像素。
// 先运行：astro-trial/envs/formats/bin/python -I test/formats/make_fixtures.py
// 运行：node --test test/formats/
import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync, readdirSync, existsSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { decodeFrame, decodeVideo, detectFormat, frameToFITS } from "../../public/kernel/formats/index.js";
import { parseFITS } from "../../public/kernel/fits.js";

const DIR = fileURLToPath(new URL("../out/formats-fixtures/", import.meta.url));
const have = existsSync(DIR);
const files = have ? readdirSync(DIR).filter((f) => !f.includes(".ref.")) : [];

function loadRef(stem) {
  const j = JSON.parse(readFileSync(DIR + stem + ".ref.json", "utf8"));
  const b = readFileSync(DIR + stem + ".ref.f32");
  j.data = new Float32Array(b.buffer, b.byteOffset, b.byteLength / 4);
  return j;
}

function comparePlanes(fr, ref, tol = 0) {
  assert.equal(fr.w, ref.w, "宽度");
  assert.equal(fr.h, ref.h, "高度");
  assert.equal(fr.planes.length, ref.nc, "通道数");
  const n = ref.w * ref.h;
  let maxd = 0, bad = 0;
  for (let c = 0; c < ref.nc; c++) {
    const p = fr.planes[c];
    for (let i = 0; i < n; i++) {
      const r = ref.data[c * n + i], v = p[i];
      if (Number.isNaN(r) && Number.isNaN(v)) continue;
      const d = Math.abs(v - r);
      if (d > tol * Math.max(1, Math.abs(r))) bad++;
      if (d > maxd) maxd = d;
    }
  }
  assert.equal(bad, 0, `像素不一致 ${bad} 个，最大差 ${maxd}`);
}

test("样本已生成", { skip: !have && "缺少 test/out/formats-fixtures（先运行 make_fixtures.py）" }, () => {
  assert.ok(files.length > 20);
});

for (const f of files) {
  if (f.endsWith(".ser")) continue;
  const stem = f.replace(/\.(tif|xisf|fits\.fz|dng)$/, "");
  if (!existsSync(DIR + stem + ".ref.json")) continue;
  test(`decodeFrame ${f}`, async () => {
    const buf = readFileSync(DIR + f);
    const fr = await decodeFrame(f, buf.buffer.slice(buf.byteOffset, buf.byteOffset + buf.byteLength));
    const ref = loadRef(stem);
    const lossyFloat = /f32_(dither|nodither)|hcompress_f32/.test(f);
    comparePlanes(fr, ref, lossyFloat ? 1e-6 : 0);
    for (const [k, v] of Object.entries(ref.hdr)) assert.equal(fr.hdr[k], v, `hdr ${k}`);
    assert.ok(fr.source.format);
    // 转成 FITS 再用内核的 FITS 读取，像素应一致
    const fits = frameToFITS(fr);
    const back = parseFITS(fits.buffer);
    comparePlanes({ w: back.w, h: back.h, planes: back.planes }, ref, lossyFloat ? 1e-6 : 1e-7);
  });
}


for (const f of files.filter((x) => x.endsWith(".ser"))) {
  const stem = f.replace(/\.ser$/, "");
  test(`decodeVideo ${f}`, async () => {
    const v = await decodeVideo(f, { path: DIR + f });
    assert.equal(v.count, 6);
    for (const i of [0, v.count - 1]) {
      const fr = await v.frame(i);
      comparePlanes(fr, loadRef(`${stem}_f${i}`));
      if (stem.includes("bayer")) assert.equal(fr.bayer, "RGGB");
      if (!stem.includes("bgr")) assert.match(fr.hdr["DATE-OBS"], /^2026-09-01T22:00:0/);
    }
    assert.equal(v.hdr.INSTRUME, "ZWO ASI224MC");
    await v.close();
  });
}

test("格式识别（扩展名 + 魔数）", () => {
  const b = (s) => new TextEncoder().encode(s);
  assert.equal(detectFormat("a.fits", b("SIMPLE  =                    T")), "fits");
  assert.equal(detectFormat("a.fz", b("SIMPLE  =                    T")), "fits-fz");
  assert.equal(detectFormat("a.bin", b("XISF0100\0\0\0\0\0\0\0\0")), "xisf");
  assert.equal(detectFormat("x.ser", b("LUCAM-RECORDER")), "ser");
  assert.equal(detectFormat("x", b("RIFF\0\0\0\0AVI LIST")), "avi");
  assert.equal(detectFormat("a.CR2", new Uint8Array([0x49, 0x49, 42, 0, 16, 0, 0, 0, 0x43, 0x52])), "raw");
  assert.equal(detectFormat("a.dng", new Uint8Array([0x49, 0x49, 42, 0])), "dng");
  assert.equal(detectFormat("a.tif", new Uint8Array([0x4d, 0x4d, 0, 42])), "tiff");
  assert.equal(detectFormat("a.orf", new Uint8Array([0x49, 0x49, 0x52, 0x4f])), "raw");
  assert.equal(detectFormat("a.raf", b("FUJIFILMCCD-RAW 0201")), "raw");
  assert.equal(detectFormat("a.cr3", new Uint8Array([0, 0, 0, 24, 0x66, 0x74, 0x79, 0x70, 0x63, 0x72, 0x78, 0x20])), "raw");
  assert.equal(detectFormat("a.txt", b("hello")), null);
});
