// 兼容性数据矩阵：每类数据跑一遍内核，按预期判定 通过/失败/错误，输出 test/out/matrix.md（+ matrix.json、缩略图）
// 用法：node test/matrix.mjs [用例名过滤正则] [--timeout 秒]
import fs from "node:fs";
import path from "node:path";
import { spawnSync } from "node:child_process";
import { readFITSFile } from "./lib/fits.mjs";
import * as S from "./lib/stars.mjs";
const { robustStats } = S;

const HERE = path.dirname(new URL(import.meta.url).pathname);
const DATA = path.join(HERE, "out", "matrix-data"), OUT = path.join(HERE, "out", "matrix");
const args = process.argv.slice(2);
const filt = args.find((a) => !a.startsWith("--") && !/^\d+$/.test(a));
const ti = args.indexOf("--timeout"), TIMEOUT = (ti >= 0 ? +args[ti + 1] : 300) * 1000;
fs.mkdirSync(OUT, { recursive: true });
spawnSync(process.execPath, [path.join(HERE, "gen-fixtures.mjs")], { stdio: "inherit" });

// 人话错误：含中文、不含 JS 内部错误字样
const friendly = (r) => !!r.error && /[一-龥]/.test(r.error) && !/undefined|null|NaN|TypeError|RangeError|Cannot read|is not a function|of undefined|Maximum call stack|Invalid array length/i.test(r.error);
const usedNames = (r) => (r.frames || []).filter((f) => f.ok).map((f) => f.name);
const imageOK = (r) => r.ok && r.w > 0 && r.h > 0 && r.finiteFrac === 1 && r.rgbaMean > 2;
const why = (cond, msg) => (cond ? null : msg);
const NOTE = { seestar_alnilam: "马赛克帧部分重叠，传统软件可配准后裁切；剔除属合理行为，记录用了几张供跟踪" };
const all = (...c) => { const bad = c.filter(Boolean); return bad.length ? { pass: false, note: bad.join("；") } : { pass: true }; };

// 每个用例：类别、说明、期望、判定函数（r = 本用例结果，R = 全部结果）
const CASES = [
  ["color_cmos_calibrated", "彩色 CMOS", "ASI294MC，8 亮 + 6 暗 + 6 平 + 6 偏置（真实数据）", "出彩色图，≥6 张入选",
    (r) => all(why(imageOK(r), "没出图"), why(r.channels === 3, `通道数 ${r.channels}`), why(r.used >= 6, `只用了 ${r.used} 张`))],
  ["color_cmos_ngc292", "彩色 CMOS", "NGC 292（另一目标），8 亮 + 暗 + 偏置，无平场", "出彩色图",
    (r) => all(why(imageOK(r), "没出图"), why(r.channels === 3, `通道数 ${r.channels}`), why(r.used >= 6, `只用了 ${r.used} 张`))],
  ["lights_only", "只有亮场", "8 张亮场，无任何校准帧", "出图（跳过校准）",
    (r) => all(why(imageOK(r), "没出图"), why(r.used >= 6, `只用了 ${r.used} 张`))],
  ["mono_cmos_wasp12", "黑白 CMOS", "WASP-12b，U16M2 4096²，8 张已校准黑白帧", "出黑白图（单通道线性）",
    (r) => all(why(imageOK(r), "没出图"), why(r.channels === 1, `通道数 ${r.channels}`), why(r.used >= 6, `只用了 ${r.used} 张`))],
  ["seestar_ngc2244", "Seestar 一体机", "Seestar S30，GRBG，1080×1920 竖幅，10 张（马赛克任务）", "出彩色图",
    (r) => all(why(imageOK(r), "没出图"), why(r.channels === 3, `通道数 ${r.channels}`), why(r.used >= 5, `只用了 ${r.used} 张`))],
  ["seestar_alnilam", "Seestar 一体机", "Seestar S30，参宿二，10 张马赛克帧（5 个面板，相邻面板中心差约 0.5°，视场约 1.2°×2.1°）", "出彩色图；不重叠的帧可剔除但要说明",
    (r) => all(why(imageOK(r), "没出图"), why(r.channels === 3, `通道数 ${r.channels}`), why(r.used >= 2, `只用了 ${r.used} 张`), why((r.frames || []).every((f) => f.ok || f.why), "有帧被剔除但没说明"))],
  ...[["bitpix_16_bzero", "16 位无符号（BZERO=32768）"], ["bitpix_32", "32 位整数"], ["bitpix_32_bscale", "32 位整数 + BSCALE=0.5"],
    ["bitpix_-32", "32 位浮点（ADU）"], ["bitpix_-32_normalized", "32 位浮点（0–1 归一化）"], ["bitpix_-64", "64 位浮点"]].map(([id, d]) =>
    [id, "BITPIX", `${d}；800×600 裁剪，5 亮 5 暗 5 平 5 偏置`, "出图，且与 16 位版本一致（对齐后逐通道相关 ≥ 0.99，不含最亮 1%）",
      (r, R) => { const c = corrWith(id, "bitpix_16_bzero"); r.corr = c; return all(why(imageOK(r), "没出图"), why(r.channels === 3, `通道数 ${r.channels}`), why(id === "bitpix_16_bzero" || c >= 0.99, `与 16 位结果相关 ${fmt(c, 4)}`)); }]),
  ["bitpix_16_lights", "BITPIX", "16 位，只有亮场（8 位用例的对照组）", "出图",
    (r) => all(why(imageOK(r), "没出图"))],
  ["bitpix_8", "BITPIX", "8 位，只有亮场（全部亮场共用一条映射：最小值–99.9% 压到 0–250）", "出图，且与 16 位亮场版本对齐后逐通道相关 ≥ 0.95（不含最亮 1%；8 位量化有损）",
    (r) => { const c = corrWith("bitpix_8", "bitpix_16_lights"); r.corr = c; return all(why(imageOK(r), "没出图：" + (r.error || "")), why(c >= 0.95, `与 16 位结果相关 ${fmt(c, 4)}`)); }],
  ...["RGGB", "GRBG", "GBRG", "BGGR"].map((p) => [`bayer_${p}`, "拜耳排列", `${p}（同一天区裁剪偏 1 像素得到）`, "颜色与 RGGB 一致（R/G、B/G 偏差 < 5%）",
    (r) => { const d = colorDev(r, "bayer_RGGB"); r.colorDev = d; return all(why(imageOK(r), "没出图"), why(r.channels === 3, `通道数 ${r.channels}`), why(d != null && d < 5, `颜色偏差 ${fmt(d, 1)}%`)); }]),
  ["bayer_xbayroff", "拜耳排列", "数据偏 1 列，BAYERPAT=RGGB + XBAYROFF=1", "颜色与 RGGB 一致（< 5%）",
    (r) => { const d = colorDev(r, "bayer_RGGB"); r.colorDev = d; return all(why(imageOK(r), "没出图"), why(d != null && d < 5, `颜色偏差 ${fmt(d, 1)}%`)); }],
  ["rgb_3plane", "已去拜耳 RGB", "NAXIS3=3 浮点 FITS，400×300，5 张", "出彩色图，尺寸接近输入（≥ 90%，允许裁掉抖动边缘）",
    (r) => all(why(imageOK(r), `没出有效图（成片均值 ${fmt(r.rgbaMean, 1)}，有限值比例 ${fmt(r.finiteFrac, 3)}，各通道中值 ${JSON.stringify(r.linMedian)}）`), why(r.channels === 3, `通道数 ${r.channels}`), why(r.w >= 360 && r.h >= 270, `尺寸 ${r.w}×${r.h}`))],
  ["mixed_targets", "混合目标", "NGC 2264 ×6 + NGC 292 ×6 在同一文件夹", "不把两个目标叠在一起（分组或明确提示）",
    (r) => { if (!r.ok) return all(why(friendly(r), "报错不是人话：" + r.error)); const u = usedNames(r); const a = u.filter((n) => /2264/.test(n)).length, b = u.filter((n) => /292/.test(n)).length; return all(why(imageOK(r), "没出图"), why(!(a && b), `两个目标混叠：NGC 2264 ${a} 张 + NGC 292 ${b} 张`)); }],
  ["mixed_sizes", "混合尺寸", "800×600 ×5 + 640×480 ×2", "用 5 张大图，剔除小图并说明",
    (r) => all(why(imageOK(r), "没出图"), why(r.used === 5, `用了 ${r.used} 张`), why((r.frames || []).filter((f) => /small/.test(f.name)).every((f) => !f.ok && f.why), "小图没有剔除说明"))],
  ["corrupt_truncated_one", "损坏文件", "6 张好帧 + 1 张数据截断一半", "出图，坏帧剔除并说明",
    (r) => all(why(imageOK(r), "没出图：" + (r.error || "")), why(r.used === 6, `用了 ${r.used} 张`), why(reasonFor(r, /truncated/), "坏帧没有剔除说明"))],
  ["corrupt_header_only", "损坏文件", "6 张好帧 + 1 张只有头（2880 字节）", "出图，坏帧剔除并说明",
    (r) => all(why(imageOK(r), "没出图：" + (r.error || "")), why(r.used === 6, `用了 ${r.used} 张`), why(reasonFor(r, /headeronly/), "坏帧没有剔除说明"))],
  ["corrupt_garbage", "损坏文件", "6 张好帧 + 1 个随机字节 .fits + 1 个空文件", "出图，坏文件剔除并说明",
    (r) => all(why(imageOK(r), "没出图：" + (r.error || "")), why(r.used === 6, `用了 ${r.used} 张`), why(reasonFor(r, /garbage/) && reasonFor(r, /empty/), "坏文件没有剔除说明"))],
  ["corrupt_no_end", "损坏文件", "6 张好帧 + 1 张头缺 END", "出图，坏帧剔除并说明",
    (r) => all(why(imageOK(r), "没出图：" + (r.error || "")), why(r.used === 6, `用了 ${r.used} 张`), why(reasonFor(r, /noend/), "坏帧没有剔除说明"))],
  ["corrupt_all_truncated", "损坏文件", "3 个文件全部截断", "不崩溃，人话错误且指出文件损坏",
    (r) => all(why(!r.ok, "居然出图了"), why(friendly(r), "报错不是人话：" + r.error), why(/损坏|截断|不完整|读不|无法读取|不是.*FITS|拷贝/.test(r.error || ""), "错误原因说错了：" + r.error))],
  ["single_light", "单张亮场", "1 张 ASI294MC 亮场", "出图或人话提示",
    (r) => (r.ok ? all(why(imageOK(r), "图无效")) : all(why(friendly(r), "报错不是人话：" + r.error)))],
  ["single_mono_phd2", "单张亮场", "PHD2 模拟器单帧，752×580 黑白", "出图或人话提示",
    (r) => (r.ok ? all(why(imageOK(r), "图无效")) : all(why(friendly(r), "报错不是人话：" + r.error)))],
  ["float_with_nan", "浮点含 NaN", "32 位浮点，每帧左侧 24–40 列为 NaN", "出图且输出不含 NaN",
    (r) => all(why(r.ok, "没出图：" + (r.error || "")), why(r.finiteFrac === 1, `输出有限值比例 ${fmt(r.finiteFrac, 4)}`), why(r.rgbaMean > 2, "成片全黑"))],
  ["darks_300_only", "混合曝光暗场", "5 亮 + 5 张 300s 暗场（对照组）", "出图",
    (r) => all(why(imageOK(r), "没出图"))],
  ["darks_mixed_exposure", "混合曝光暗场", "5 亮 + 300s 暗场 ×5 + 30s 暗场 ×5", "按曝光匹配暗场：背景与对照组差 < 3σ",
    (r) => { const d = darkDev(r); r.darkDev = d; return all(why(imageOK(r), "没出图"), why(d != null && d < 3, `背景偏离对照组 ${fmt(d, 1)}σ（混用了不同曝光的暗场）`)); }],
  ["header_quirks", "头解析边界", "OBJECT 含引号和斜杠、CONTINUE 长字符串、HIERARCH、COMMENT 里的引号", "出图，OBJECT 正确解析",
    (r) => all(why(imageOK(r), "没出图"), why(r.object === "NGC 2264 'Cone' / Christmas Tree", `OBJECT 解析为 ${JSON.stringify(r.object)}`))],
];

const fmt = (v, d = 2) => (v == null || !Number.isFinite(v) ? "—" : (+v).toFixed(d));
const results = {};
function reasonFor(r, re) { const f = (r.frames || []).find((x) => re.test(x.name)); return !!(f && !f.ok && f.why); }
function lin(id) { const p = path.join(OUT, id + ".fits"); return fs.existsSync(p) && results[id]?.ok ? readFITSFile(p) : null; }
// 两个输出的相关系数：先用星点匹配对齐（两次运行可能选了不同参考帧/裁切），再在 A 的像素上双线性取 B 的值
function corrWith(a, b) {
  const A = lin(a), B = lin(b);
  if (!A || !B || A.planes.length !== B.planes.length) return null;
  const LA = S.lum(A.planes), LB = S.lum(B.planes);
  const m = S.matchStars(S.detect(LA, A.w, A.h).stars, S.detect(LB, B.w, B.h).stars);
  if (!m) return null;
  let worst = 1; // 各通道分别算，取最差（不同 BITPIX 的通道间基底可以不同）
  for (let c = 0; c < A.planes.length; c++) {
    // 只比对照组 99% 分位以下的像素：8 位数据的亮星核心本来就饱和截断，不该算进一致性
    const cap = S.pct(Array.from(B.planes[c].filter((v, i) => i % 7 === 0 && Number.isFinite(v))), 0.99);
    let sa = 0, sb = 0, saa = 0, sbb = 0, sab = 0, n = 0;
    for (let y = 8; y < A.h - 8; y += 2) for (let x = 8; x < A.w - 8; x += 2) {
      const [u, v] = S.applyA(m.T, x, y);
      const xa = A.planes[c][y * A.w + x], yb = S.sample(B.planes[c], B.w, B.h, u, v);
      if (!Number.isFinite(xa) || !Number.isFinite(yb) || yb > cap) continue;
      sa += xa; sb += yb; saa += xa * xa; sbb += yb * yb; sab += xa * yb; n++;
    }
    worst = Math.min(worst, (sab - (sa * sb) / n) / Math.sqrt((saa - (sa * sa) / n) * (sbb - (sb * sb) / n)));
  }
  return worst;
}
function colorDev(r, refId) {
  const R = results[refId]; if (!r.ok || !R?.ok || r.channels !== 3 || R.channels !== 3) return null;
  const q = (m) => [m[0] / m[1], m[2] / m[1]], a = q(r.linMedian), b = q(R.linMedian);
  return 100 * Math.max(Math.abs(a[0] / b[0] - 1), Math.abs(a[1] / b[1] - 1));
}
function darkDev(r) {
  const A = lin("darks_mixed_exposure"), B = lin("darks_300_only"); if (!A || !B || A.w !== B.w) return null;
  let worst = 0;
  for (let c = 0; c < A.planes.length; c++) {
    const sa = robustStats(A.planes[c].filter((v, i) => i % 5 === 0 && v !== 0)), sb = robustStats(B.planes[c].filter((v, i) => i % 5 === 0 && v !== 0));
    worst = Math.max(worst, Math.abs(sa.med - sb.med) / (sb.sigma || 1e-9));
  }
  return worst;
}

const todo = CASES.filter(([id]) => !filt || new RegExp(filt).test(id));
for (const [id] of todo) {
  const dir = path.join(DATA, id), prefix = path.join(OUT, id);
  for (const ext of [".json", ".png", ".fits"]) fs.rmSync(prefix + ext, { force: true });
  process.stdout.write(`[matrix] ${id} … `);
  const p = spawnSync(process.execPath, ["--max-old-space-size=4096", path.join(HERE, "lib", "case-runner.mjs"), dir, prefix], { timeout: TIMEOUT, encoding: "utf8" });
  let r;
  if (fs.existsSync(prefix + ".json")) r = JSON.parse(fs.readFileSync(prefix + ".json", "utf8"));
  else r = { ok: false, error: p.error?.code === "ETIMEDOUT" ? `超时（>${TIMEOUT / 1000}s）` : `进程异常退出 code=${p.status} signal=${p.signal}：${(p.stderr || "").slice(-300)}`, crashed: true };
  results[id] = r;
  console.log(r.ok ? `出图 ${r.w}×${r.h}×${r.channels} 用 ${r.used} 张 ${r.seconds}s` : `错误：${r.error}`);
}
// 判定（放在全部跑完之后，因为有的用例要和对照组比）
const rows = [];
for (const [id, cat, desc, expect, judge] of todo) {
  const r = results[id];
  let v;
  try { v = judge(r, results); } catch (e) { v = { pass: false, note: "判定异常：" + e.message }; }
  const status = v.pass ? "✅ 通过" : r.crashed ? "💥 崩溃" : !r.ok && !friendly(r) ? "⛔ 错误" : "❌ 失败";
  rows.push({ id, cat, desc, expect, status, pass: v.pass, note: [v.note, NOTE[id]].filter(Boolean).join("；"), r });
}
const L = [];
const np = rows.filter((x) => x.pass).length;
L.push(`# 兼容性数据矩阵`, "", `生成时间：${new Date().toISOString()} · node ${process.version} · 内核 public/core.js · 通过 ${np}/${rows.length}`, "");
L.push("状态：✅ 通过 = 符合期望；❌ 失败 = 跑完了但不符合期望；⛔ 错误 = 抛出非人话错误（JS 内部错误等）；💥 崩溃 = 进程超时/崩溃。缩略图在 test/out/matrix/<用例>.png。", "");
L.push("| 类别 | 用例 | 数据 | 期望 | 状态 | 结果 | 说明 |", "|---|---|---|---|---|---|---|");
for (const x of rows) {
  const r = x.r;
  const c = r.counts ? `亮${r.counts.lights}/暗${r.counts.darks}/平${r.counts.flats}/偏${r.counts.biases}` : "";
  const res = r.ok ? `${r.w}×${r.h}×${r.channels}，用 ${r.used}/${(r.used ?? 0) + (r.rejected ?? 0)}，${r.seconds}s，${r.maxRSS_MB}MB` : `${r.seconds ?? "—"}s：${String(r.error).slice(0, 120)}`;
  const rej = (r.frames || []).filter((f) => !f.ok).slice(0, 3).map((f) => `${f.name.slice(0, 28)}：${f.why}`).join("；");
  L.push(`| ${x.cat} | \`${x.id}\` | ${x.desc}（识别：${c}） | ${x.expect} | ${x.status} | ${res} | ${[x.note, rej && "剔除 " + rej].filter(Boolean).join("；").replace(/\|/g, "/")} |`);
}
L.push("", "## 未覆盖（需要后续补数据/环境）", "",
  "- 单反 RAW（CR2/NEF/ARW）：SCORECARD 列为下一阶段。",
  "- 500 帧 4K 容量测试：需要合成大数据集（可用 gen-fixtures 思路复制帧），本机磁盘/时间成本高，未纳入默认矩阵。",
  "- 浏览器矩阵（Chrome / Edge / Safari / Firefox）：目前 e2e 只跑本地 Chrome；其它浏览器需人工或 CI。",
  "- 真实的 BGGR/GBRG 相机、ROWORDER=TOP-DOWN 声明的数据：目前用裁剪偏移合成。");
fs.writeFileSync(path.join(HERE, "out", "matrix.md"), L.join("\n") + "\n");
fs.writeFileSync(path.join(HERE, "out", "matrix.json"), JSON.stringify(rows.map(({ r, ...x }) => ({ ...x, result: { ...r, frames: undefined, logs: undefined } })), null, 1));
console.log(`\n[matrix] 通过 ${np}/${rows.length}，写出 test/out/matrix.md`);
