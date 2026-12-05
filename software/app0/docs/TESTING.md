# 测试与评测

目标：让 docs/SCORECARD.md 里"全面超越传统软件栈 + 生产级"的每一条都能用命令量化验收。
测试代码全部在 `test/`，零依赖（node ≥ 20；e2e 需要 python3 和本地 Chrome CDP 服务）。产物写到 `test/out/`（不进 git）。

## 怎么跑

| 命令 | 内容 | 时长（M3 Max） | 产物 |
|---|---|---|---|
| `npm test` | 单元测试（node:test） | ~10 s | 终端输出 |
| `npm run bench` | 在 full55（NGC 2264，55 亮 + 18 暗 + 20 平 + 50 偏置）上跑内核，和传统栈 A/B 比客观指标 | ~2 min | `test/out/bench.md`、`bench.json`、`bench/crops_*.png`、`bench-history.jsonl` |
| `npm run bench:reuse` | 只重算指标，复用上次内核产物（产物被别的进程改写过会自动重跑） | ~40 s | 同上 |
| `npm run matrix` | 兼容性数据矩阵（33 个用例） | ~3 min | `test/out/matrix.md`、`matrix.json`、`matrix/<用例>.png` |
| `npm run fixtures` | 只生成矩阵数据（matrix 会自动调用） | ~5 s | `test/out/matrix-data/` |
| `npm run e2e` | 浏览器端到端（18 个文件子集） | ~30 s | `test/out/e2e.md`、`e2e.json`、`e2e/*.png` |
| `npm run e2e:full` | 浏览器端到端（full55 全部 143 个文件） | 数分钟 | 同上 |

单独跑某些矩阵用例：`node test/matrix.mjs "bayer_|bitpix"`（正则）。bench 的内核产物目录可用 `--out DIR` 指定，避免多人同时跑时互相覆盖。

依赖的外部数据（只读）：`test/full55/` 是指向 `astro-trial/data/` 的符号链接；基准图在 `astro-trial/out/graxpert/`、`astro-trial/out/siril/ngc2264/`。

### e2e 的前提

- Chrome daemon 在跑：`python3 ~/.agents/chrome-cdp/cdpd.py status`。没在跑就先启动，并在 Chrome 里允许一次连接。
- 脚本自己起 `python3 -m http.server`（绑 127.0.0.1、随机端口、以 app0 为根），记录 PID，结束时只杀这个 PID。
- 只在 `ctx.new_page()` 新标签页里操作，测完关闭自己的标签页，不调用 `browser.close()`。
- 不用 `set_input_files`（> 50MB 会失败）：页面内 fetch 本地服务上的文件 → `new File()` → `DataTransfer` → 对 `[data-testid=drop]` 派发 `drop` 事件。
- 下载检查不会写到 ~/Downloads：拦截 `HTMLAnchorElement.prototype.click`，拿到 blob URL 后在页面里读回大小和文件头。
- 依赖的 data-testid：`drop` `start` `status` `result` `error` `cancel` `download-png` `download-jpg` `download-fits` `download-report` `restart`，状态读 `body[data-state]`。UI 改版时请保留。

## 单元测试覆盖（test/unit.mjs）

- FITS：内核 writeFITS → parseFITS 往返逐值一致（1/3 平面、非 2880 对齐尺寸）；内核读 BITPIX 8/16/32/−32/−64 + BZERO/BSCALE 物理值正确；截断数据给人话错误。
- 头解析边界：字符串内转义引号与斜杠、数值后注释/布尔/科学计数/负数、CONTINUE 长字符串、COMMENT/HISTORY 里的引号和等号、跨多个 2880 块、缺 END 抛人话错误、重复关键字取第一个。
- 帧分类：IMAGETYP 各种写法、FRAME 关键字、无头时看路径/文件名、IMAGETYP 优先于文件名。
- 找星与匹配：像素积分高斯合成星场，已知平移 (12.3, −7.8) + 旋转 0.7°；内核 detectStars 质心误差中位数 < 0.1px，内核 matchStars 全图最大误差 < 0.1px；测试侧匹配器（bench 用）同样 < 0.1px，并能识别上下镜像 + 0.5 倍缩放。
- 指标自检：卫星轨迹检测器对 2.4σ 细线能检出，无轨迹时不误报。
- 确定性：同输入同参数两次运行，线性结果和成片逐位一致；单线程与 4 线程结果逐位一致。
- 流水线：合成拜耳数据集出彩色图、6 张全用上；没有亮场时给人话错误。

## 画质基准：方法

**比较对象**（同一份数据 NGC 2264，ASI294MC Pro + HaO3，55×300s）：

| 简称 | 文件 | 类型 |
|---|---|---|
| 我们（线性） | 内核 `linear` 输出 | 线性叠加，未去背景 |
| A 叠加 | `astro-trial/out/graxpert/ngc2264_stack.fits` | Siril 1.4.5 校准 + 配准 + 剔除叠加，线性 |
| A PCC | `astro-trial/out/siril/ngc2264/ngc2264_2_pcc.fit` | A 叠加 + 去背景 + PCC，线性 |
| B 去背景 | `astro-trial/out/graxpert/ngc2264_bge.fits` | A 叠加 + GraXpert AI 去背景，线性 |
| B 降噪 | `astro-trial/out/graxpert/ngc2264_bge_dn.fits` | B 去背景 + GraXpert AI 降噪，线性（最强基准） |
| 我们（成片） | 内核 `rgba` | 8 位成片 |
| A 成片 | `astro-trial/out/siril/ngc2264/ngc2264_4_pcc_final.jpg` | Siril PCC + rmgreen + autostretch（4024×2702 全分辨率版，shots/ 里的是 1400 宽缩略） |
| B 成片 | `astro-trial/out/graxpert/ngc2264_bge_dn_view.jpg` | B 降噪 + rmgreen + autostretch（4144×2822 全分辨率版） |

公平原则：**线性对线性、成片对成片**；所有区域在同一个参考坐标系里定义，再映射到每张图的原生像素上测，不重采样被测图。

**对齐**：参考坐标系 R = Siril 线性叠加（4144×2822，FITS 存储行序）。每张图用测试侧独立实现（`test/lib/stars.mjs`，不依赖内核）找星，三角形相似不变量投票 → 两点 RANSAC（同时试镜像）→ 最近邻迭代仿射最小二乘，得到 R→X 的仿射变换（含缩放、旋转、镜像）。典型残差：线性 0.06–0.16px，JPEG 成片 0.5–0.8px。

**共同有效区**：线性图里全 0 的行列 = 叠加没覆盖到；成片按四边黑边判定。所有图有效区在 R 中的交集再内缩 24px。

**对比裁剪图**：星云核心（R 中亮度中值最高的 128px 格）、暗背景（最低的格）、边角（共同有效区按成片方向的左上角），每块 360×360 R 像素，按 B 成片的显示方向排列，各图按变换双线性取样。`crops_final.png` 各自原样显示；`crops_linear.png` 用统一物理标尺（减各自背景、除以光度比 k、同一条 asinh 曲线），可直接目视比较噪声和星点。

## 指标定义

| 指标 | 定义 | 判定（对照 SCORECARD） |
|---|---|---|
| 背景噪声（主） | R 中 128px 格子按亮度中值取最暗 15% 作背景格。每张图在原生像素上把对应 4×4 R 像素面积的块求和，块和做 3σ 迭代剔除后取 1.4826×MAD，再除以光度比 k（同一批星孔径流量比值的中位数）换成参考流量单位。块求和消除去拜耳/配准插值造成的像素相关性，跨分辨率、跨软件公平。逐格与 Siril 配对求比值，报中位数和 bootstrap 95% CI | 比值 ≤ 1 通过；CI 含 1 记"≈ 持平"（按通过）；否则不通过 |
| 背景噪声（辅） | 单像素 σ/k × 缩放（白噪声假设，插值图会偏乐观）；σ/天空（各软件归一化会改变天空底电平，跨软件不可比，仅参考） | — |
| 星点锐度 | 同一批星（R 中流量排名 30–1500、15px 内无邻星、所有线性图都能测、非饱和），径向高斯拟合（ln I 对 r² 以 I² 加权线性回归），换算到 R 像素；与 Siril 逐星配对比值 + bootstrap CI | 同上 |
| 背景平坦度 | 成片 16×12 网格，每格亮度第 25 百分位，取"背景格"（R 线性中值低于中位数的 96 格）的极差，单位满幅 %。全网格极差也列出，但它主要由星云亮度和拉伸强度决定 | ≤ B |
| 背景色中性 | 背景格内较暗一半像素的各通道中值 → 跨格中值，(max−min)/mean。另列最暗 15% 天空格的绝对色阶差作参考 | < 2% |
| 星色 | 测星候选在成片里的星晕（亮度 0.2–0.92，避开饱和白核），减环形背景；偏绿 = G/((R+B)/2)−1 的中位数，偏青 = (G+B)/2/R−1，散布 = (B−R)/(R+G+B) 的 16–84 百分位半宽 | 参考（窄带数据星色本来就受限） |
| 黑边 | 四边连续近黑（亮度 < 2/255 的像素过半）的行/列数 | 0 |
| 线条 | 成片有效区逐行/列各通道均值，与 ±8 邻居中值之差 > max(3 色阶, 8×MAD) | 0 |
| 卫星轨迹 | 线性图降采样到约 1000px；未平滑图上 > 4σ、外接框 ≤ 15px 且不细长（二阶矩长短轴比 < 4）的连通块当作星并膨胀掩掉；3×3 盒式平滑后 2.5σ 掩膜做 Hough；要求可见长度 > 200、亮点 > 150、沿线填充率 > 40%。合成测试中单像素 1.2σ 的 3px 宽细线可检出 | 0 |
| 热像素 | 每通道孤立尖峰：> 局部背景 + 10σ、3×3 局部最大、8 邻域均值 < 峰高 25%，每百万像素个数。插值叠加会把残留热像素抹开，对插值图是下限 | ≤ Siril |
| 分辨率 | 像素尺度（相对传感器，由星点匹配得到）和输出面积占传感器的比例 | 尺度 1.00 且面积 ≥ 95% |
| 朝向 | 成片相对 B 成片是否镜像、旋转角 | 不镜像、旋转 < 1° |
| 耗时 / 内存 | 内核在独立 node 子进程里跑完整流程的墙钟时间（含读盘）和 `process.resourceUsage().maxRSS`（含 worker 线程）。A/B 的时间引自 astro-trial/REPORT.md 与日志，非本脚本测量 | ≤ 60 s；内存参考 |

## 兼容性矩阵用例（test/matrix.mjs）

真实数据：ASI294MC 带全套校准帧、NGC 292、只有亮场、WASP-12b 黑白 4096²、Seestar S30 NGC 2244 / 参宿二（马赛克）、同一文件夹两个目标、单张亮场（彩色 / PHD2 黑白）。
合成数据（从真实帧裁 800×600 再转换，生成器 `test/gen-fixtures.mjs`）：BITPIX 16+BZERO / 32 / 32+BSCALE / −32 / −32 归一化 / −64 / 8（只亮场，对照 16 位亮场）；拜耳 RGGB/GRBG/GBRG/BGGR（裁剪偏 1 像素得到，颜色须与 RGGB 一致）与 XBAYROFF；RGB 三平面；混合尺寸；截断一半 / 只有头 / 随机字节 + 空文件 / 缺 END / 全部截断；浮点含 NaN 列；混合曝光暗场（300s + 伪造 30s，须与只有 300s 的对照组背景差 < 3σ）；头里有引号/CONTINUE/HIERARCH。

状态：✅ 通过；❌ 跑完但不符合期望；⛔ 抛出非人话错误；💥 超时/崩溃。每个用例在独立子进程里跑（默认超时 300s）。

## 当前基线

### v0（评测开始时的单文件 core.js，2026-11-01 早）

| 验收项 | 我们 v0 | A Siril | B GraXpert | 判定 |
|---|---|---|---|---|
| 背景噪声（块噪声，相对 Siril） | 1.17 | 1.00 | 0.97 / 0.68（降噪后） | ❌ |
| 中位 FWHM（R 像素） | 3.08 | 2.08 | 2.08 | ❌ |
| 背景平坦度（背景格，满幅 %） | 15.42 | 7.06 | 7.71 | ❌ |
| 背景色中性 | 4.00% | 0.82% | 1.97% | ❌ |
| 黑边 | 17 px | 0 | 0 | ❌ |
| 热像素 / Mpx | 2594 | 0.7 | 0.4 | ❌ |
| 分辨率 | 2072×1411（超像素减半） | 4144×2822 | 4144×2822 | ❌ |
| 朝向 | 上下镜像 | — | 基准 | ❌ |
| 耗时 / 峰值内存 | 19.7 s / 743 MB | 7.6 s 叠加 | +6.7 min 降噪 | ✅ |

完整表：`test/out/bench-v0.md`。

### kernel 1.0.0（2026-11-01 11:30 UTC 工作区版本）

| 验收项 | 我们 | A Siril | B GraXpert | 判定 |
|---|---|---|---|---|
| 背景噪声（块噪声，配对比值 [95% CI]） | 1.16 [1.15, 1.18] | 1.00 | 0.97 / 0.68（降噪后） | ❌ |
| 中位 FWHM（R 像素；配对比值） | 2.07（0.999 [0.997, 1.002]） | 2.08 | 2.08 | ✅ |
| 背景平坦度（背景格 / 全网格，满幅 %） | 25.9 / 39.9 | 7.1 / 27.3 | 7.7 / 32.8 | ❌ |
| 背景色中性 | 211% | 0.82% | 1.97% | ❌ |
| 黑边 / 线条 / 卫星轨迹 | 0 / 1 / 0 | 0 / 0 / 0 | 0 / 0 / 0 | 线条 ❌ |
| 热像素 / Mpx | 0.9 | 0.7 | 0.4 | ❌（同量级） |
| 分辨率 | 4091×2776（尺度 1.000，面积 97.1%） | 4144×2822 | 4144×2822 | ✅ |
| 朝向 | 与 B 一致 | 一致 | 基准 | ✅ |
| 耗时 / 峰值内存（node） | 42.6 s / 3.8 GB | 7.6 s 叠加 | +6.7 min 降噪 | ✅ |

兼容性矩阵 27/33 通过；单元测试 21/22 通过（CONTINUE 未支持）；e2e（18 文件子集）全部通过，点开始到出片 14 s。
问题清单：`test/out/issues.md`。内核仍在快速迭代，以 `npm run bench` 的最新输出和 `test/out/bench-history.jsonl` 为准。

## 输入格式测试（test/formats/）

`npm run test:formats`（node:test）。样本与参考数据都在 `test/out/` 下（不进 git），缺少时相应用例自动跳过。准备步骤：

```sh
PY=../astro-trial/envs/formats/bin/python        # uv venv：numpy astropy rawpy tifffile imagecodecs lz4 av
$PY -I test/formats/make_fixtures.py             # 自生成 TIFF / XISF / fpack（含 HCOMPRESS）/ SER / 合成 DNG 星场 + 参考像素
$PY -I test/formats/make_tiff_refs.py            # astro-trial 真实 16 位 TIFF 主校准帧的参考
$PY -I test/formats/make_avi_refs.py             # astro-trial 月面 AVI 首/末帧参考（PyAV）
# 相机 RAW：从 raw.pixls.us 下载到 test/out/raw-samples/，再生成 rawpy 参考
$PY -I test/formats/make_raw_refs.py
```

| 文件 | 内容 |
|---|---|
| `fixtures.test.mjs` | 自生成样本逐像素对照 astropy/tifffile（量化浮点 fpack 相对误差 ≤ 1e-6），头关键字，转 FITS 后再读回一致；格式识别 |
| `raw.test.mjs` | 每个相机 RAW：CFA 尺寸、每通道黑电平、白电平、CFA 图样与 rawpy 一致，像素逐点一致；DNG 同时测自研解码与 LibRaw |
| `tiff-real.test.mjs` / `video.test.mjs` | 真实 TIFF、真实 AVI（含采集记录 .txt）对照；AVI 只读两帧时内存增长远小于文件大小 |
| `pipeline.test.mjs` | 合成 DNG 星场 4 帧 → `prepareGroups` → `runPipeline`（1 / 2 线程）出图；真实 CR2 走通流水线 |

手动出图：`node test/formats/run-raw-pipeline.mjs test/out/formats-run/<名字> <文件...>` → PNG + JSON 报告。
