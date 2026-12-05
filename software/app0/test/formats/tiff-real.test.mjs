// 真实 16 位 TIFF（astro-trial 窄带教程的主校准帧，Deflate 压缩）对照 tifffile。
// 准备：astro-trial/envs/formats/bin/python -I test/formats/make_tiff_refs.py
import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync, readdirSync, existsSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { decodeFrame } from "../../public/kernel/formats/index.js";

const REF = fileURLToPath(new URL("../out/formats-ref/tiff/", import.meta.url));
const refs = existsSync(REF) ? readdirSync(REF).filter((f) => f.endsWith(".json")) : [];
test("真实 TIFF 参考存在", { skip: !refs.length && "缺少参考（先运行 make_tiff_refs.py）" }, () => assert.ok(refs.length));
for (const j of refs) {
  const info = JSON.parse(readFileSync(REF + j, "utf8"));
  if (!existsSync(info.path)) continue;
  test(`decodeFrame ${j.replace(/\.json$/, "")}`, async () => {
    const fr = await decodeFrame(info.path, readFileSync(info.path));
    const b = readFileSync(REF + j.replace(/\.json$/, ".f32"));
    const ref = new Float32Array(b.buffer, b.byteOffset, b.byteLength / 4);
    const [h, w] = info.shape;
    assert.equal(fr.w, w); assert.equal(fr.h, h);
    let bad = 0;
    for (let i = 0; i < ref.length; i++) if (fr.planes[0][i] !== ref[i]) bad++;
    assert.equal(bad, 0);
    assert.equal(fr.source.format, "TIFF");
  });
}
