// 相机 RAW：本项目的 LibRaw WASM 构建 / 自研 DNG 解码 对照 rawpy（LibRaw 官方 Python 绑定）。
// 准备：把公开样本（raw.pixls.us，CC0）放到 test/out/raw-samples/，再运行
//   astro-trial/envs/formats/bin/python -I test/formats/make_raw_refs.py
// 校验：CFA 尺寸、每通道黑电平、白电平、CFA 图样、逐像素一致。
import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync, readdirSync, existsSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { decodeFrame } from "../../public/kernel/formats/index.js";

const S = fileURLToPath(new URL("../out/raw-samples/", import.meta.url));
const R = fileURLToPath(new URL("../out/formats-ref/raw/", import.meta.url));
const samples = existsSync(S) && existsSync(R) ? readdirSync(S).filter((f) => existsSync(R + f + ".json")) : [];

test("RAW 样本存在", { skip: !samples.length && "缺少 test/out/raw-samples 或参考数据" }, () => assert.ok(samples.length));

for (const f of samples) {
  const ref = JSON.parse(readFileSync(R + f + ".json", "utf8"));
  if (ref.error) continue;
  const modes = /\.dng$/i.test(f) ? ["own", "libraw"] : ["libraw"];
  for (const mode of modes) {
    test(`${f} [${mode === "own" ? "dng.js" : "LibRaw WASM"}]`, async () => {
      const b = readFileSync(S + f);
      const fr = await decodeFrame(f, b, { dng: mode });
      const pix = readFileSync(R + f + ".u16");
      const refPix = new Uint16Array(pix.buffer, pix.byteOffset, pix.byteLength / 2);
      // 自研 DNG 不做 LibRaw 的机型专用裁边（DNG 里没写 ActiveArea 时 LibRaw 会按机型表裁），比较重叠区域
      const dx = mode === "own" ? fr.w - ref.w : 0, dy = mode === "own" ? fr.h - ref.h : 0;
      assert.ok(dx >= 0 && dy >= 0, `尺寸 ${fr.w}x${fr.h} vs ${ref.w}x${ref.h}`);
      if (mode !== "own") { assert.equal(fr.w, ref.w); assert.equal(fr.h, ref.h); }
      const ox = mode === "own" && dx ? ref.sizes.left_margin : 0, oy = mode === "own" && dy ? ref.sizes.top_margin : 0;
      const p = fr.planes[0];
      let bad = 0;
      for (let y = 0; y < ref.h; y++) {
        const a = (y + oy) * fr.w + ox, r0 = y * ref.w;
        for (let x = 0; x < ref.w; x++) if (p[a + x] !== refPix[r0 + x]) bad++;
      }
      assert.equal(bad, 0, `像素不一致 ${bad} 个`);
      // CFA 图样（rawpy 的 raw_pattern：0=R 1=G 2=B 3=G2；以可见区域左上为原点）
      const L = "RGBG";
      const pat = ref.raw_pattern;
      if (pat.length === 2) {
        assert.equal(fr.bayer, L[pat[0][0]] + L[pat[0][1]] + L[pat[1][0]] + L[pat[1][1]]);
        assert.equal(fr.hdr.BAYERPAT, fr.bayer);
      } else {
        assert.equal(fr.xtrans.length, 6);
        for (let r = 0; r < 6; r++) assert.equal(fr.xtrans[r], pat[r].map((c) => L[c]).join(""));
        assert.equal(fr.hdr.BAYERPAT, undefined);
      }
      // 黑电平：source.black 是 CFA 单元内逐位置的值；按颜色索引对照 rawpy 的 black_level_per_channel
      const per = fr.source.blackPatternSize || 2;
      for (let r = 0; r < per; r++) for (let c = 0; c < per; c++) {
        const ch = pat[r % pat.length][c % pat.length];
        assert.equal(fr.source.black[r * per + c], ref.black_per_channel[ch], `黑电平 (${r},${c})`);
      }
      assert.equal(fr.source.white, ref.white, "白电平");
      assert.equal(fr.hdr.SATURATE, ref.white);
      assert.equal(fr.hdr.ROWORDER, "TOP-DOWN");
      assert.ok(fr.hdr.INSTRUME, "INSTRUME");
      assert.ok(fr.hdr.EXPTIME > 0, "EXPTIME");
      assert.ok(fr.hdr.ISOSPEED > 0, "ISOSPEED");
      assert.match(fr.hdr["DATE-LOC"], /^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d/);
      assert.equal(fr.hdr.GPS, undefined);
    });
  }
}
