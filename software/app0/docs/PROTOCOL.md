# 0号App 内核协议（kernel 1.1）

内核 = `public/core.js`（入口，re-export）+ `public/kernel/*.js`（实现）+ `public/worker.js`（处理 Worker）。
纯 ES 模块、零依赖、无 DOM；浏览器 Worker 与 node 测试共用同一份代码。所有计算在本机完成，数据不上传。

## 1. 直接调用（JS）

```js
import { runPipeline, renderLinear, writeFITS, parseHeader, classify, friendlyError } from "./core.js";
const r = await runPipeline(groups, load, opts, log, progress, signal);
```

### 参数

| 参数 | 说明 |
|---|---|
| `groups` | `{ lights, darks, flats, biases }`，每项至少 `{ name, file }`（浏览器 File）或 `{ name, path }`（node）。暗场/平场/偏置场可为空数组 |
| `load(item, start?, end?)` | 返回 `Promise<ArrayBuffer>`：文件 `[start, end)` 字节区间；省略 start/end 时返回整个文件。传 `null` 时用默认实现（`item.file.slice(start,end).arrayBuffer()`） |
| `opts` | 见第 3 节；未给的项用默认值 |
| `log(msg)` | 人话日志（中文） |
| `progress(frac, msg, stage)` | `frac` 0..1 单调不减；`stage` ∈ `masters` / `inspect` / `stack` / `finish` |
| `signal` | 可选 `AbortSignal`。取消后抛 `AbortError`（`err.name === "AbortError"`），并终止所有子线程 |

### 返回值

| 字段 | 说明 |
|---|---|
| `w, h` | 成片尺寸（**全分辨率**，已自动裁掉覆盖不足的边） |
| `rgba` | `Uint8ClampedArray(w*h*4)`，显示顺序（第一行在上，与 Siril/GraXpert 显示一致） |
| `linear` | `[R, G, B]`（黑白为 `[L]`）`Float32Array(w*h)`，线性叠加结果（未去背景/调色，ADU），显示顺序。带 `linear.meta = { topDown, header, history }`，`writeFITS(linear, w, h)` 会自动写入 HISTORY 等关键字并按 FITS 惯例自下而上存储（`ROWORDER='BOTTOM-UP'`） |
| `previewRaw` | `{ w, h, rgba }` 或 `null`：参考帧**未校准**的原始数据（去拜耳 + 自动拉伸），尺寸、裁切与成片**完全相同**，用于"处理前/后"对比 |
| `report` | 质检报告（可 JSON 下载），结构见第 6 节：`{ frames, used, rejected, rejectedPct, reference, calibration, timeChecks, time, segments, astrometry, quality, timings, crop, palette, kernel }` |
| `history` | 处理步骤字符串数组（英文 ASCII，与 FITS HISTORY 相同） |
| `timings` | 各阶段秒数：`scan, masters, analyze, align, stack, crop, background, color, denoise, stretch, total` |
| `refName` | 参考帧文件名 |
| `object` | 目标名（FITS OBJECT） |
| `crop` | `{ x0, y0, x1, y1 }` 裁切框（参考帧坐标，显示顺序） |
| `kernel` | 内核版本号 |
| `filter` | 滤镜名（FITS FILTER，供 `renderLinear` 判断双窄带） |
| `segments` | 仅在设置了 `opts.segments` 且**没有**给 `opts.onSegment` 时返回：分段叠加结果数组（结构同 `onSegment` 的参数）。帧多时请用回调，避免一次占住全部内存 |

### 只重做后期

`renderLinear(linear, w, h, opts, env)` → `{ rgba, palette, stretch }`。用同一份线性数据换参数重新出片（去背景/调色/降噪/拉伸），无需重新叠加。`env = { filter, log, progress, onStage, check, stageDone, history }` 均可省略。

### 错误

所有面向用户的错误都是中文、带下一步建议。`friendlyError(err)` → `{ code, msg }`：

| code | 含义 |
|---|---|
| `cancelled` | 用户取消 |
| `data` | 数据问题（没有亮场、找不到星、帧对不上、重叠太小等），`msg` 说明原因与建议 |
| `memory` | 内存不足 |
| `read` | 文件读不出来 |
| `internal` | 意外错误（附原始信息） |

## 2. Worker 消息（`public/worker.js`）

**发给 Worker：**

| 消息 | 说明 |
|---|---|
| `{ groups, opts }` | 开始完整处理（`groups` 里是 File，可直接结构化克隆） |
| `{ type: "cancel" }` | 取消当前任务（随后收到 `error`，`code: "cancelled"`） |
| `{ type: "render", opts }` | 用上一次的线性结果只重做后期（几秒），回 `done`（带 `rerender: true`） |

**Worker 发出：**

| type | 字段 |
|---|---|
| `log` | `msg` |
| `progress` | `frac`, `msg`, `stage`（`masters` / `inspect` / `stack` / `finish`） |
| `stage` | `name`, `label`, `preview: { w, h, rgba }`（≤640 px 宽的小预览）。`name` 依次为 `stack`（叠加完成，线性自动拉伸）、`background`、`color`、`denoise`、`final` |
| `done` | `w, h, rgba, fits`（Uint8Array，完整 FITS 文件字节）`, report, refName, object, history, timings, previewRaw, crop, kernel`，`rerender?` |
| `frame` | （`opts.exportFrames` 时）逐帧 L1 帧：`index, name, kind`（`calibrated` / `registered`）`, w, h, time, T, quality, fits`（Uint8Array） |
| `segment` | （`opts.segments` 时）分段叠加：`index, n, frames`（文件名）`, start, mid, weightedMid, end, mjdMid, w, h, fits` |
| `error` | `code`, `msg`（见上表） |

`rgba`、`fits`、`previewRaw.rgba`、`stage.preview.rgba`、`frame.fits`、`segment.fits` 以 Transferable 方式传出。`frame`/`segment` 消息在 `done` 之前陆续到达（每条一帧/一段，UI 可边收边存，例如打包 zip）。

Worker 内部会再开 `kernel/task-worker.js` 子线程池（嵌套 Worker）并行处理；浏览器不支持时自动退回单线程。

## 3. opts（UI 可放在"详情/高级"里）

| 键 | 默认 | 说明 |
|---|---|---|
| `threads` | `0` | 并行线程数，0 = 自动（CPU 核数 − 1，最多 8）。1 = 单线程（最省内存） |
| `bandMB` | `64` | 每个行带缓冲上限（MB）。越小越省内存、越慢 |
| `memoryMB` | `0` | 行带任务的总内存预算（MB），0 = 自动（浏览器 0.4×deviceMemory，限 512–3072；node 3072）。帧很多时自动减少同时进行的行带任务 |
| `adaptiveDemosaic` | `{}` | 噪声自适应去拜耳（见第 4 节）；`false` 关闭（全图色差插值）。`{ a0, a1 }` 为平坦/结构阈值（相对本区域纯噪声活动度的倍数，默认 2 / 6） |
| `cosmetic` | 自动 | 动态孤立坏点检测：默认只在没有主暗场时启用（有暗场时用坏点表 + 叠加剔除）。`true` 强制开、`false` 关 |
| `exportFrames` | `false` | 时域输出：`"registered"`（校准 + 去拜耳 + 配准到参考帧、与叠加同一裁边的逐帧 L1 帧，已做局部背景归一化与流量缩放）或 `"calibrated"`（只校准的 CFA/单色帧，原始几何，头里带配准变换 TA..TF 与原始 WCS）。需要 `onFrame`（Worker 里自动发 `frame` 消息） |
| `exportCosmetic` | `true` | `calibrated` 逐帧输出是否做坏点表修正（与 Siril/ccdproc 逐像素比对时设 `false`） |
| `onFrame` | – | （仅直接调用）`async (f) => {}`，`f = { index, name, kind, w, h, planes, time, T, quality }`，`planes` 可直接交给 `writeFITS(planes, w, h)`（带头信息） |
| `segments` | `null` | 按时间分段叠加：`{ frames: N }` 每 N 帧一段，或 `{ minutes: M }` 按曝光中点每 M 分钟一段；可加 `minFrames`（少于此数的段丢弃）。各段与整晚叠加同一参考帧、同一裁边，可直接做差分测光 |
| `onSegment` | – | （仅直接调用）`async (s) => {}`，`s = { index, n, frames, start, mid, weightedMid, end, mjdMid, w, h, linear }`，`linear` 可直接 `writeFITS(s.linear, s.w, s.h)` |
| `reject` | `true` | 离群剔除（卫星、飞机、宇宙线） |
| `sigmaLow` / `sigmaHigh` | `4` / `3` | 剔除阈值（σ） |
| `weighting` | `"noise"` | 每帧权重：`noise`（按噪声，逆方差）/ `none` |
| `normalize` | `"local"` | 帧间归一化：`local`（局部，抵消每帧不同的光害梯度）/ `global` / `none` |
| `minStarsFrac` | `0.35` | 星数低于中位数的这个比例视为有云，剔除 |
| `maxFwhmRatio` | `1.6` | 星点比中位数胖这么多倍视为失焦/抖动，剔除 |
| `maxRms` | `1.0` | 对齐残差上限（像素） |
| `crop` | `true` | 自动裁掉覆盖不足的边 |
| `gradient` | `true` | 去背景梯度（光害） |
| `gradientDegree` | `2` | 背景曲面阶数（1–3；越高越能去复杂梯度，但越可能伤到大片星云） |
| `color` | `true` | 色彩校准（背景中性化 + 星点白平衡） |
| `palette` | `"auto"` | `auto`：滤镜名像双窄带（HaO3、L-eNhance、L-eXtreme、Duo…）时合成 HOO，否则 `rgb` |
| `haInGreen` | `0.3` | HOO 时把多少 Ha 混入绿色（0 = 品红色 Ha，0.3 = 橙红色） |
| `oiiiBoost` | `1` | HOO 时 OIII 线性增益（`"auto"` 按信号分布估计） |
| `scnr` | `"auto"` | RGB 配色时的去绿强度（0–1，`auto` = 0.8）；HOO 时不用 |
| `denoise` | `1` | 降噪强度（0 关，0.5 轻，1 标准，1.6 强） |
| `saturation` | `1.15` | 饱和度（1 = 自然） |
| `targetBg` | `0.12` | 拉伸后天空背景亮度（0–1） |
| `targetMedian` | `0.2` | 拉伸后整幅中位亮度上限（星云多的视场里防止过拉） |
| `blackSigma` | `2.5` | 黑点在天空背景下方多少个噪声 σ |
| `linkMix` | `1` | 拉伸配色：0 = 严格保持色比（色彩浓），1 = 各通道同一曲线（星点白、弱信号可见） |
| `previewRaw` | `true` | 生成"处理前"对比图 |
| `onStage` | – | （仅直接调用）阶段回调 `({ name, label, preview })` |

## 4. 处理流程

1. 读头 → 以最常见尺寸为准，尺寸不一致的帧剔除并说明。读出每帧的曝光、温度、增益/offset、滤镜、拜耳、行序、合并（`kernel/calplan.js: frameMeta`）与时间（`frameTime`）。
2. 校准规划（`calplan.js`）：
   - 暗场按（曝光、增益、offset）分组，每组取温度中位数；亮场也按同样的键分组。每组亮场挑暗场：同曝光（±2%）→ 直接减主暗场（含偏置）；曝光不同且有偏置 → `偏置 + (主暗场 − 偏置) × t亮/t暗`（优先用不短于亮场、温度最近的暗场）；没有偏置 → 只能直接减曝光最接近的暗场并告警。增益/offset 不同的暗场只在没有别的可用时才用，并报错误级提示。
   - 平场只用与亮场滤镜一致的那些；平场的基底依次用：与平场同曝光的暗场组（平场暗场）→ 主偏置 → 最短曝光暗场的中位数（近似）。每张平场减基底后按中心 64 行中位数归一化，sigma 裁剪合成，再按拜耳四个位置分别归一化到中位数 1（单色整体归一化）。
   - 行序（ROWORDER）与亮场相反的校准帧，读取时自动上下翻转。
3. 主校准帧：分行带读取、逐像素 3σ 裁剪平均（帧数 ≥ 8 用均值/标准差迭代，否则中位数/MAD）；内存与帧数×行带成正比，与图像大小无关。主校准帧放在 SharedArrayBuffer（node、跨源隔离的浏览器）中由子线程共享，否则每线程一份。
4. 坏点表：暗电流图（有偏置时为 主暗场 − 偏置）按拜耳位置比同色中位数高 5σ 以上、且在最亮的 1% 内的热/温像素 + 平场里低于同色邻居 50% 的冷/死像素；用同色 8 邻居中位数替代。
5. 校准帧体检（`healthChecks`）：结果写入 `report.calibration.checks`（见第 7 节）。
6. 逐帧分析（并行）：校准 → 坏点修正 → 超像素亮度 → 背景网格 → 找星（FWHM、圆度、孔径流量、饱和标记）→ 单像素噪声（同色相邻差，MAD 起步后 3.5σ 裁剪标准差精化，不受整数量化影响）→ 星点颜色。
7. 选参考帧（星数正常、星点锐、噪声低、指向与多数帧一致）→ 对齐：三角形相似匹配求初值 + 全部星点仿射最小二乘精修（支持中天翻转 180°）。流量比（透明度）只用非饱和、非最亮 25% 的配对星。
8. 质检与原因（`report.frames[].code`）：读不出/截断 `READ`；OBJECT 或头里指向与多数帧不同 `OTHER_TARGET`；背景亮度 > 2 倍中位数且噪声明显升高 `BRIGHT_SKY`（天亮/月光/灯光）；星数少且星点流量下降 `CLOUDS`；星点偏胖 `BLUR`；被拉长 `TRAILED`；配准残差大 `ALIGN`；对不上 `NO_MATCH`；几乎无星 `NO_STARS`。
9. 叠加（按行带并行，受 `memoryMB` 约束的并发）：对每个行带，从每帧只读需要的源行（`load(item, a, b)`）→ 按该帧校准组校准 → 坏点表 → 预白平衡（参考帧星点颜色，除以噪声单位）→ 噪声自适应全分辨率去拜耳 → 局部归一化（减去本帧背景网格，乘流量比）→ 可分离 Lanczos-3 重采样（下限钳制防黑圈）→ 逐像素逐通道逆方差加权 sigma 裁剪（中位数/MAD 一轮 + 加权均值/标准差一轮，低 4σ 高 3σ）→ 加回全部帧背景的加权平均。
   - 噪声自适应去拜耳：每个像素的局部活动度（横/竖梯度 3×3 平均）与本区域纯噪声活动度（活动度中位数）比较；平坦天空（< 2 倍）R/B 用二次 B 样条型可分离核（本色格点 [1,2,1]/4、格点间 [1,3,3,1]/8）、G 用梅花格 [1/2 + 4×1/8] 或四邻平均，三通道互不借用样本；结构区（> 6 倍：星点、星云边缘）用梯度加权色差插值；之间线性过渡。效果：平坦背景的块噪声下降、通道间不相关；星点 FWHM 不变（见 bench）。代价：平坦区 R/B/G 有约 1 像素尺度的低通（这些区域信号低于噪声）。`adaptiveDemosaic: false` 可关闭。
10. 自动裁边（覆盖率 ≥ 85%）。
11. 可选时域输出：分段叠加（同一参考帧、同一裁边）与逐帧 L1 帧（见第 3 节 `segments` / `exportFrames`）。
12. 预览（非科研产物）：去背景 → 背景中性化 + 星点白平衡 → HOO 合成或 SCNR → 小波降噪 → arcsinh 拉伸。后期功能暂缓，不再扩展；科研/后期请用线性 FITS。

可复现：不使用随机数；任务之间独立、合并顺序固定，结果与线程数无关、逐位一致（单元测试覆盖）。

## 5. 算法出处（自行按公开文献实现，未移植任何 GPL/LGPL 代码）

| 环节 | 参考 |
|---|---|
| 去拜耳 | J. Hamilton, J. Adams, US Patent 5,629,734 (1997，已过期)：带二阶校正的方向绿色插值；D. Menon, G. Calvagno, "Color image demosaicking: an overview", *Signal Processing: Image Communication* 26 (2011)；S.-C. Pei, I.-K. Tam, "Effective color interpolation in CCD color filter arrays using signal correlation", *IEEE TCSVT* 13(6) 2003。梯度倒数平方加权与预白平衡为本项目设计 |
| 选择算法 | C. A. R. Hoare, "Algorithm 65: Find", *CACM* 4(7) 1961（中位数/分位数） |
| 鲁棒统计 | MAD 估计 σ（F. R. Hampel, 1974）；sigma 裁剪合成：常规天文做法（如 P. B. Stetson 1987 DAOPHOT 文献中的迭代裁剪思想） |
| 星点对齐 | E. J. Groth, "A pattern-matching algorithm for two-dimensional coordinate lists", *AJ* 91 (1986)；F. G. Valdes et al., "FOCAS automatic catalog matching algorithms", *PASP* 107 (1995)（三角形不变量匹配） |
| 重采样 | E. Catmull, R. Rom, "A class of local interpolating splines" (1974)；R. Keys, "Cubic convolution interpolation for digital image processing", *IEEE TASSP* 29(6) 1981 |
| 小波降噪 | J.-L. Starck, F. Murtagh, J. Fadili, *Sparse Image and Signal Processing* (Cambridge, 2010)：starlet（B3 样条 à trous）变换与各层噪声系数；T. Cai, B. Silverman, "Incorporating information on neighbouring coefficients into wavelet estimation", *Sankhyā B* 63 (2001)（邻域收缩） |
| 拉伸 | R. Lupton et al., "Preparing red-green-blue images from CCD data", *PASP* 116 (2004)（arcsinh 保色拉伸） |
| 去绿 | "平均中性" SCNR：G' = min(G, (R+B)/2) 的常见公开描述 |
| 背景 | 网格采样 + 迭代剔除的最小二乘多项式曲面（常规做法） |
| 校准 | 标准 CCD 校准关系 (raw − bias − t·D)/F（如 S. B. Howell, *Handbook of CCD Astronomy*, 2nd ed., Cambridge 2006, §4.5）；暗电流按曝光线性换算；与 Astropy ccdproc（M. Craig et al., Zenodo 10.5281/zenodo.1069648）与 Siril 1.4.5 逐像素比对验证（第 7 节）。实现为本项目自写 |
| 噪声自适应去拜耳 | 平坦区二次 B 样条插值核：M. Unser, "Splines: a perfect fit for signal and image processing", *IEEE Signal Processing Magazine* 16(6) 1999；按局部活动度在平滑插值与色差插值间混合为本项目设计 |
| 时间 | FITS 时间约定：A. H. Rots et al., "Representations of time coordinates in FITS", *A&A* 574, A36 (2015)（DATE-OBS/DATE-AVG/MJD-*、TIMESYS） |
| WCS | E. W. Greisen, M. R. Calabretta, "Representations of world coordinates in FITS", *A&A* 395 (2002)；M. R. Calabretta, E. W. Greisen, *A&A* 395 (2002)（TAN 投影）；D. L. Shupe et al., "The SIP Convention for Representing Distortion in FITS Image Headers", ASP Conf. Ser. 347 (2005)（翻转时 SIP 系数变号规则由定义推出） |
| 长字符串 | FITS Standard 4.0 §4.2.1.2（CONTINUE 约定） |

## 6. 输入格式（`kernel/formats/`）

`runPipeline` 本身只读 FITS。其它格式先经 `prepareGroups(groups, load, { log, progress, signal })` 解码并转成内存里的 FITS（Blob），
`worker.js` 在调用 `runPipeline` 前已自动做这一步。也可以直接取统一帧结构：

```js
import { decodeFrame, decodeVideo, detectFormat, frameToFITS, prepareGroups } from "./core.js";
const f = await decodeFrame(name, arrayBuffer);
// → { hdr, w, h, planes: Float32Array[], bayer?: "RGGB"|…, xtrans?: ["GGRGGB", …6 行], source: { format, … } }
const v = await decodeVideo(name, file, { sidecar });   // → { count, w, h, hdr, source, frame(i), close() }，按需逐帧读取
```

| 格式 | 解码 | 说明 |
|---|---|---|
| 相机 RAW：CR2、CR3、NEF、ARW、RAF、ORF、RW2、PEF（及 LibRaw 支持的其它） | LibRaw 0.22.3 WASM（`public/vendor/libraw/`，按需动态加载） | 未去马赛克的可见区域 CFA 原始值；RAF X-Trans 用 `xtrans` 标出（无 `BAYERPAT`） |
| DNG（无压缩 / 无损 JPEG / Deflate） | 自研（`dng.js` + `ljpeg.js`），不支持的变体回退 LibRaw | 有损 DNG 明确拒绝 |
| 压缩 FITS `.fz`：RICE_1、GZIP_1、GZIP_2、HCOMPRESS_1、NOCOMPRESS；浮点量化与抖动 | 自研（`fpack.js`、`hcompress.js`） | PLIO_1 不支持；HCOMPRESS 只做 SMOOTH=0 |
| XISF：UInt8/16/32、Float32/64，平面/交织，attachment/inline/embedded，zlib、lz4、lz4hc（含 `+sh` 字节重排） | 自研（`xisf.js`） | zstd 不支持 |
| TIFF：8/16/32 位整数、32/64 位浮点，单通道/RGB，条带/瓦片，无压缩/LZW/Deflate/PackBits，预测器 2/3，BigTIFF | 自研（`tiff.js`） | JPEG 压缩 TIFF 不支持 |
| SER（单色、拜耳、RGB/BGR，8/16 位，帧时间戳） | 自研（`video.js`） | 字节序标志按规范，标志为 0 时按数据判断 |
| AVI（未压缩 DIB 8 位调色板 / 24、32 位 BGR、Y800、Y16、YUY2/UYVY 取亮度；idx1 与 OpenDML 索引） | 自研（`video.js`） | MJPEG/H.264/HuffYUV 等压缩编码不支持；`sidecar` 可传 SharpCap/ASICap/FireCapture 的 .txt 记录补充曝光、增益、拜耳排列 |

`hdr` 为标准化 FITS 关键字（有就填）：`INSTRUME EXPTIME ISOSPEED GAIN DATE-OBS BAYERPAT XBAYROFF YBAYROFF ROWORDER BLKLEVEL SATURATE FOCALLEN FOCRATIO LENS CCD-TEMP CAMROT IMAGETYP`。
相机 RAW 的 `DATE-OBS` 是相机设置的本地时间（EXIF 不带时区，`source.timeIsLocal = true`）。
`planes` 按文件存储顺序，`ROWORDER` 说明行序；RAW 数值为原始 ADU（未减黑电平）。
`source` 里有解码细节；**隐私字段**（`gps`、`bodySerial`、`artist`，列在 `source.privateFields`）不会写进任何输出 FITS。

`prepareGroups` 转换时：RAW 对所有帧（亮/暗/平/偏置）一致地减去黑电平（校准关系不变，没有偏置场时平场也正确），
统一黑电平的 16 位数据用 `BZERO` 无损存成 16 位，其余存 32 位浮点；X-Trans 先做简单的同色邻域插值成 RGB（只为接入现有拜耳/RGB 流程）。
SER/AVI 属于幸运成像流程，`prepareGroups` 会明确拒绝。

## 7. 质检报告、线性 FITS 与时域接口（kernel 1.1）

### 7.1 `report` 结构

| 字段 | 说明 |
|---|---|
| `frames[]` | 每张亮场（按文件名排序）：`name, ok, code?, why?`（中文原因，`code` 见第 4 节第 8 步）`, stars, fwhm`（逐帧矩估计，像素）`, round, noise`（单像素噪声 ADU）`, level`（各通道背景）`, transparency`（星点流量 / 参考帧）`, weight, weightC`（各通道权重，最大 1）`, matched, rms, dx, dy, rot, scale, T`（参考帧像素 → 本帧像素的仿射 `{a,b,c,d,e,f}`：`u=a·x+b·y+c, v=d·x+e·y+f`，0 起、文件行序）`, time` |
| `frames[].time` | `{ start, mid, end }`（ISO 8601 UTC，毫秒）`, mjdMid, jdMid, exp, source`（取自哪个关键字）`, warn?`（`MISSING` / `LOCAL_ONLY` / `NO_EXPTIME` / `LOCAL_TIMESYS`）。支持 DATE-OBS（含日期 + TIME-OBS/UT）、DATE-AVG、MJD-OBS、MJD-AVG、JD/JD-OBS、EXPSTART/EXPEND、DATE-END、带时区后缀的 ISO；曝光中点 = 开始 + 曝光/2（有 DATE-AVG/MJD-AVG 时直接用） |
| `timeChecks[]` | 时间问题汇总 `{ code: "TIME_*", severity, count, msg, advice }` |
| `time` | 参与叠加的帧：`{ start, end, mid, weightedMid, n }`（`weightedMid` 按叠加权重） |
| `calibration` | `{ checks[], summary: {error, warn, info}, plan[], masters }`。`plan[]` 每个亮场曝光组：`{ exp, gain, offset, temp, frames, dark: { exp, temp, n, mode: direct|scaled|nearest, ratio } | null, how }`；`masters`：`bias {n, median, noise, gain, offset}`、`darks[] {n, exp, temp, gain, offset, median, role: dark|flat-dark}`、`flat {n, base, exp, filter, medianFrac, satFrac, vignette}`、`defects {hot, cold}` |
| `calibration.checks[]` | `{ code, severity: info|warn|error, msg（中文人话）, advice（下一步建议）, frames?（相关文件，最多 20） }`，代码：`NO_DARK NO_FLAT FEW_DARKS FEW_FLATS FEW_BIASES SIZE_MISMATCH BINNING_MISMATCH BAYER_MISMATCH ROWORDER_MISMATCH DARK_EXPTIME_SCALED DARK_EXPTIME_MISMATCH DARK_TEMP_MISMATCH DARK_GAIN_MISMATCH DARK_MIXED_EXPTIME DARK_UNUSED BIAS_LONG_EXPOSURE BIAS_GAIN_MISMATCH BIAS_OFFSET_MISMATCH BIAS_ABOVE_DARK BIAS_ABOVE_LIGHT FLAT_FILTER_MISMATCH FLAT_MIXED_FILTER FLAT_OVEREXPOSED FLAT_BRIGHT FLAT_UNDEREXPOSED FLAT_DIM FLAT_STRANGE FLAT_NO_DARK`。阈值：暗场温差 > 2°C 提示、> 5°C 警告；平场中位亮度 < 5% 或 > 90% 满幅（或 > 1% 像素饱和）为错误级，< 15% 或 > 75% 警告；暗场/平场 < 5 张警告、< 10 张提示 |
| `segments[]` | 分段：`{ index, n, frames, start, mid, weightedMid, end, mjdMid }` |
| `astrometry` | `{ source: header|none, ctype?, hint?: { ra, dec, scale }, note }` |
| `quality` | 与 FITS 质量关键字相同（见下） |
| `reference` | 参考帧文件名 |

### 7.2 线性 FITS（`writeFITS(linear, w, h)`）

32 位浮点，三平面（彩色）或单平面，`ROWORDER='BOTTOM-UP'`（与 Siril 输出同向），HISTORY 逐条记录：输入、每个校准组的公式与主校准帧、坏点、预白平衡、配准、叠加（归一化、权重、剔除参数与剔除比例）、去拜耳/重采样、裁边、WCS 来源。主要关键字：

- 观测：`OBJECT FILTER INSTRUME TELESCOP FOCALLEN XPIXSZ YPIXSZ GAIN OFFSET CCD-TEMP SITELAT SITELONG EXPTIME`（单帧）`TOTEXP NCOMBINE`。
- 时间（UTC）：`TIMESYS DATE-OBS`（第一帧开始）`DATE-END`（最后一帧结束）`DATE-AVG`（权重中点）`MJD-OBS MJD-END MJD-AVG`。
- 质量：`QCSTATUS`（`OK` / `WARN` / `CAL_ERROR`）`NINPUT NREJECT REJPCT FWHMMED`（逐帧矩估计 FWHM 中位数）`ALIGNRMS CALBIAS CALDARK CALFLAT CALNERR CALNWARN`，以及 `REFFRAME CROPX0 CROPY0`。
- WCS：参考帧头里有 WCS（如 ASIAIR/NINA 的解析结果，TAN 或 TAN-SIP）时，按裁边与行序换算后写出（`WCSAXES=2`，`CRPIX` 平移/翻转，`CD`/`PC` 第二列与 SIP 系数按翻转变号）；同时写 `RA DEC PIXSCALE`（角秒/像素）作为解析提示。没有 WCS 时只写提示关键字。

分段叠加 FITS 另带 `SEGMENT NSEGMENT`；逐帧 `registered` 帧带 `ORIGFILE REFFRAME FWHM TRANSP WEIGHT ALIGNRMS DATE-OBS/DATE-END/DATE-AVG/MJD-AVG` 与同一 WCS；`calibrated` 帧保持原始几何、原始 WCS 与 `BAYERPAT/ROWORDER`，并带配准变换 `TA..TF`。

### 7.3 差分测光预留接口

差分测光本身未实现。需要的数据都已给出：逐帧曝光中点 UTC（`frames[].time`）、逐帧配准变换（`frames[].T`，可与参考帧 WCS 组合得到逐帧 WCS；`calibrated` 帧也保留各自原始 WCS）、逐帧质量（`fwhm, round, noise, level, transparency, weight, ok/code`）、校准状态（`QCSTATUS`、`calibration.checks`）。后续测光模块可直接在 `registered` L1 帧或分段叠加上做孔径测光：同一参考帧、同一裁边，像素坐标一一对应；`registered` 帧已乘流量比（透明度归一化），做绝对差分时用 `calibrated` 帧 + `T` 或把 `TRANSP` 乘回。

### 7.4 盲解析（WCS）现状与后续方案

当前不做浏览器内盲解析：WCS 只继承参考帧头里采集软件的解析结果。在 NGC 2264 数据上与 ASTAP（D50 星表）独立解析比较，继承的 WCS 偏差中位数约 7.6″（约 2.4 像素，像素尺度 3.19″），角落 12″（ASTAP 只拟合 TAN、未拟合畸变）；各帧自带 WCS 之间也有约 4 像素的不一致，说明采集软件的解析只适合定位、不适合精确天体测量。
后续方案（浏览器内、MIT 兼容）：用 Gaia DR3（ESA 数据，署名即可使用）按 HEALPix 切成 ~1–2 MB 的亮星瓦片放 CDN 按需取；以头里 `RA/DEC/PIXSCALE` 为先验做"近盲"匹配（星点四边形/三角形几何哈希，D. Lang et al., "Astrometry.net: Blind astrometric calibration of arbitrary astronomical images", *AJ* 139 (2010) 的思路自写，不移植其 GPL 代码与索引），再用匹配星做 TAN + 2/3 阶 SIP 最小二乘；无先验时退化为全天四边形哈希（索引体积较大，需单独评估）。

### 7.5 校准正确性验证（NGC 2264 第 1 张亮场，同一套 50 偏置 / 18 暗场 / 20 平场）

脚本在 `tools/calib-validate/`（需要 Astropy ccdproc 与 Siril；输出不进 git）。

| 对照 | 方法 | 差异的鲁棒 σ | 差异 > 1σ亮场噪声 的像素 | 结论 |
|---|---|---|---|---|
| Astropy ccdproc 2.5.1（同曝光暗场） | 同样的主校准帧定义（3σ 裁剪平均；平场减偏置、逐帧中位数归一、按拜耳位置归一），逐像素差 | 0.0027 ADU（亮场单像素噪声 25.0 ADU 的 1.1×10⁻⁴） | 0.006% | 一致（差异来自两种 sigma 裁剪实现在少数离群像素上的不同取舍） |
| ccdproc（暗场换算：暗场标为 600s、亮场 300s） | `subtract_dark(scale=True)` 对 (主暗场 − 主偏置) | 0.17 ADU（7×10⁻³ σ） | 0.004% | 一致 |
| Siril 1.4.5 `calibrate_single`（Siril 自己的主暗场/主平场，`-cfa -equalize_cfa`） | 每个拜耳位置拟合一个比例（两者平场归一常数不同）后逐像素差 | 0.0009–0.0021 ADU | 0.005–0.011% | 一致 |
