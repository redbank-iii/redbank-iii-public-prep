// 端到端：非 FITS 帧 → prepareGroups（转内存 FITS）→ 现有 runPipeline → 出图。
// 1) 合成星场 DNG 序列（4 帧，有平移，RGGB）——应能完整出图；
// 2) 真实相机 RAW（raw.pixls.us 样本，日间照片、无星）——只验证能读进流水线，深空流程找不到星属于预期。
import { test } from "node:test";
import assert from "node:assert/strict";
import { existsSync, readdirSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { prepareGroups } from "../../public/kernel/formats/index.js";
import { runPipeline, friendlyError } from "../../public/core.js";

const FIX = fileURLToPath(new URL("../out/formats-fixtures/", import.meta.url));
const RAWS = fileURLToPath(new URL("../out/raw-samples/", import.meta.url));

// 同时支持 { path }（原始文件）和 { file }（prepareGroups 生成的内存 FITS）
async function load(item, start, end) {
  if (item.file) return start === undefined ? item.file.arrayBuffer() : item.file.slice(start, end).arrayBuffer();
  const fs = await import("node:fs/promises");
  const b = await fs.readFile(item.path);
  const ab = b.buffer.slice(b.byteOffset, b.byteOffset + b.byteLength);
  return start === undefined ? ab : ab.slice(start, end);
}

const synth = existsSync(FIX) ? readdirSync(FIX).filter((f) => /^synth_light_\d\.dng$/.test(f)).sort() : [];

for (const threads of [1, 2]) {
  test(`合成 DNG 星场 → runPipeline 出图（threads=${threads}）`, { skip: synth.length < 2 && "缺少合成 DNG（先运行 make_fixtures.py）", timeout: 300000 }, async () => {
    const groups = { lights: synth.map((f) => ({ name: f, path: FIX + f })), darks: [], flats: [], biases: [] };
    const logs = [];
    const g2 = await prepareGroups(groups, load, { log: (m) => logs.push(m) });
    assert.ok(g2.lights.every((it) => it.file && it.file.size > 0));
    const r = await runPipeline(g2, load, { threads, denoise: 0 }, (m) => logs.push(m), () => {});
    assert.ok(r.w > 500 && r.h > 300, `成片尺寸 ${r.w}x${r.h}`);
    assert.equal(r.linear.length, 3, "彩色（拜耳 RGGB 去马赛克）");
    assert.equal(r.report.used, synth.length, JSON.stringify(r.report.frames.map((f) => [f.name, f.ok, f.why])));
    // 有内容：不是全黑/全白
    let lo = 0, hi = 0;
    for (let i = 0; i < r.rgba.length; i += 4) { if (r.rgba[i + 1] < 5) lo++; else if (r.rgba[i + 1] > 250) hi++; }
    const n = r.rgba.length / 4;
    assert.ok(lo < n * 0.5 && hi < n * 0.2, `成片像素分布异常 lo=${lo} hi=${hi}`);
    assert.ok(r.history.some((h) => /CFA RGGB/.test(h)), r.history.join("\n"));
  });
}

const real = existsSync(RAWS) ? readdirSync(RAWS).filter((f) => /\.(CR2|NEF|ARW|ORF|PEF|RAF)$/.test(f)) : [];
test("真实相机 RAW 能进入流水线（日间样本，无星属预期）", { skip: !real.length && "缺少 raw-samples", timeout: 600000 }, async () => {
  const pick = real.find((f) => f.endsWith(".CR2")) || real[0];
  // 同一张 RAW 用两次凑够 2 帧，只为走通"RAW → 流水线"这条路
  const groups = { lights: [{ name: "a_" + pick, path: RAWS + pick }, { name: "b_" + pick, path: RAWS + pick }], darks: [], flats: [], biases: [] };
  const logs = [];
  const g2 = await prepareGroups(groups, load, { log: (m) => logs.push(m) });
  try {
    const r = await runPipeline(g2, load, { threads: 1, denoise: 0 }, (m) => logs.push(m), () => {});
    assert.ok(r.w > 0 && r.rgba.length === r.w * r.h * 4);
  } catch (e) {
    const f = friendlyError(e);
    // 允许的失败：数据问题（找不到星/对不上），不允许读取或内部错误
    assert.equal(f.code, "data", `${f.code}: ${f.msg}`);
  }
  assert.ok(logs.some((m) => /拜耳|彩色/.test(m)), logs.join("\n"));
});
