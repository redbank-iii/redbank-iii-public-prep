# 0号App 验收标准：全面超越传统软件栈 + 生产级

基准（传统栈）：同一份数据 NGC 2264（ASI294MC Pro + HaO3，55×300s，含 dark/flat/bias），
- A：Siril 1.4.5 标准流程 + PCC → `astro-trial/shots/siril-ngc2264_pcc_final.jpg`
- B：Siril 叠加 + GraXpert 去背景 + AI 降噪 → `astro-trial/out/graxpert/ngc2264_bge_dn.fits` / `astro-trial/shots/graxpert-ngc2264-full.jpg`（当前最强基准）

## 1. 校准与叠加质量（核心，必须全部 ≥ 传统栈）
范围调整（2026-11-01）：重点是校准、对齐、叠加、质检、可复现与元数据；后期（降噪、星点收缩、精细调色等艺术化处理）暂缓，不作为硬指标，只保留一个自动拉伸预览。用户可将线性 FITS 带到 Siril / PixInsight 自行后期。

| 指标 | 测法 | 目标 |
|---|---|---|
| 校准正确性 | 偏置 / 暗场（按曝光、温度匹配与换算）/ 平场（含平场暗场，分拜耳通道归一）/ 坏像素；与 Siril、Astropy ccdproc 对同一帧的校准结果逐像素比较 | 差异在统计噪声以内 |
| 校准帧体检 | 自动检查暗场温度/曝光/增益与亮场是否匹配、平场是否过曝或欠曝、偏置是否异常，并给出人话提示 | 合成用例全部检出 |
| 背景噪声 | 线性叠加图，无星背景区 sigma / 天空信号（同帧数） | ≤ Siril 叠加 |
| 星点锐度 | 中位 FWHM（全分辨率像素） | ≤ Siril 叠加 |
| 对齐精度 | 合成星场已知变换的残差；真实数据配准残差 | < 0.1 px（合成） |
| 坏帧剔除 | 云、失焦、跟踪抖动、卫星轨迹，原因判断准确 | 与人工判断一致 |
| 伪影 | 黑边、线条、热像素残留、卫星轨迹 | 0 / 不高于 Siril |
| 分辨率与朝向 | 全分辨率；与 Siril 一致 | 一致 |
| 线性输出 | FITS 带 WCS、HISTORY 处理记录、质量标记 | 齐全 |
| 预览 | 自动拉伸预览，背景不偏色、不发灰 | 可用即可（非硬指标） |

## 2. 易用
零安装、零注册、零目录约定；从打开网页到出片 ≤ 3 次点击；全程无术语（专业信息折叠在"详情"里）；任何失败都有人话解释和下一步建议。

## 3. 速度与容量
55×23MB 数据在普通笔记本浏览器 ≤ 60s；内存有上限（分块处理），500 帧 4K 不崩；可取消；中途出错不丢已完成的工作。

## 4. 兼容性（数据矩阵，逐项绿灯）
彩色 CMOS（RGGB 等各 Bayer）、黑白 CMOS 单通道、已去拜耳的 RGB FITS、Seestar/一体机 FITS、8/16/32/浮点 BITPIX、混合曝光暗场；Chrome / Edge / Safari / Firefox 最新版。
业余常见格式全部支持：
- 单反/微单相机 RAW：Canon CR2/CR3、Nikon NEF、Sony ARW、Fujifilm RAF（X-Trans 非拜耳）、Olympus ORF、Panasonic RW2、Pentax PEF、DNG
- 压缩 FITS（fpack .fz：Rice/GZIP/HCOMPRESS）、XISF（PixInsight）、16 位 TIFF
- 行星/月面视频：SER、AVI（逐帧解码，走幸运成像流程）
- 星野模式（RAW 用户的主要场景）：天空与地景分割、天空广角畸变配准叠加、地景固定、暗角与畸变校正、星轨合成；固定三脚架与赤道仪两种拍摄方式
- 一体机导出格式（Seestar、Dwarf、Vaonis、Unistellar 的原始数据）

## 5. 可复现与科研
线性 FITS 输出带完整处理参数（HISTORY）；同输入同参数逐位一致；质检报告可下载（JSON）。

## 6. 工程
git 版本管理、单元测试 + 真数据回归测试、端到端浏览器测试、开源协议、版本号、错误上报（本地，不收集用户数据）。
