// AVI：astro-trial 里的真实月面视频（ZWO ASI294MC Pro，RAW8 拜耳存成 8 位调色板 DIB）对照 PyAV/FFmpeg 解出的帧。
// 准备：astro-trial/envs/formats/bin/python -I test/formats/make_avi_refs.py
import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync, readdirSync, existsSync, statSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { decodeVideo, parseCaptureLog } from "../../public/kernel/formats/index.js";

const SRC = fileURLToPath(new URL("../../../astro-trial/data/Everything_Open_2026_Siril_Tutorial/Moon - Video/", import.meta.url));
const REF = fileURLToPath(new URL("../out/formats-ref/avi/", import.meta.url));
const avis = existsSync(SRC) && existsSync(REF) ? readdirSync(SRC).filter((f) => f.endsWith(".avi") && existsSync(REF + f + ".json")) : [];

test("AVI 样本存在", { skip: !avis.length && "缺少 astro-trial 月面 AVI 或参考帧" }, () => assert.ok(avis.length));

for (const f of avis) {
  test(`decodeVideo ${f}`, async () => {
    const ref = JSON.parse(readFileSync(REF + f + ".json", "utf8"));
    const sidecar = existsSync(SRC + f + ".txt") ? readFileSync(SRC + f + ".txt", "utf8") : undefined;
    const before = process.memoryUsage().rss;
    const v = await decodeVideo(f, { path: SRC + f }, { sidecar });
    assert.equal(v.count, ref.count);
    assert.equal(v.w, ref.w);
    assert.equal(v.h, ref.h);
    assert.equal(v.source.kind, "pal8");
    for (const [i, tag] of [[0, "f0"], [v.count - 1, "fN"]]) {
      const fr = await v.frame(i);
      const r = readFileSync(REF + f + "." + tag + ".u8");
      let bad = 0;
      for (let k = 0; k < r.length; k++) if (fr.planes[0][k] !== r[k]) bad++;
      assert.equal(bad, 0, `第 ${i} 帧像素不一致 ${bad} 个`);
      assert.equal(fr.bayer, "RGGB");
      assert.equal(fr.hdr.EXPTIME, sidecar ? 0.02 : undefined);
    }
    await v.close();
    assert.equal(v.hdr.INSTRUME, "ZWO ASI294MC Pro");
    assert.equal(v.hdr.GAIN, 120);
    // 按需读取：打开 + 读两帧，内存增长远小于文件大小
    const grown = process.memoryUsage().rss - before;
    assert.ok(grown < statSync(SRC + f).size / 4, `内存增长 ${grown} 字节`);
  });
}

test("采集记录解析（SharpCap/ASICap 与 FireCapture 风格）", () => {
  assert.deepEqual(parseCaptureLog("[ZWO ASI294MC Pro]\nColour Format = RAW8\nExposure = 0.02 Sec\nGain = 120\nTemperature = 3.7 C\nDebayer Type = RGGB\n"),
    { INSTRUME: "ZWO ASI294MC Pro", EXPTIME: 0.02, GAIN: 120, "CCD-TEMP": 3.7, BAYERPAT: "RGGB" });
  const fc = parseCaptureLog("Camera=ZWO ASI462MC\nShutter=4.000ms\nGain=350 (58%)\nSensor temperature=31.2°C\nColorSpace=RGB24\n");
  assert.equal(fc.INSTRUME, "ZWO ASI462MC");
  assert.equal(fc.EXPTIME, 0.004);
  assert.equal(fc.GAIN, 350);
  assert.equal(fc.BAYERPAT, undefined);
});
