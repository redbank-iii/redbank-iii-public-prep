# 数据约定 v0.1（草案）

原则：**尽量沿用现有标准，只补业余设备常缺的东西。** 背景见 `docs/VISION.md`。

## 1. 数据分级

| 级别 | 内容 | 谁产出 | 本版是否入网 |
|---|---|---|---|
| L0 | 原始帧（FITS / 相机 RAW / SER…），附校验值 | 站点 | 否：原始帧留在站点 |
| L1 | 校准帧，附 WCS | 0号内核（分段叠加 / 逐帧输出） | 下一版 |
| L2 | 叠加图像（线性，未拉伸），附 WCS、时间、质量标记、处理记录 | 0号内核 | **是** |
| L3 | 光变曲线、源表、事件通报 | 站点提交 / 内核测光（下一版） | **是**（测光点） |

## 2. L2 FITS 必备关键字

0号内核输出的线性 FITS 已全部写入；其他软件产出的 FITS 也能入网，缺的字段平台会标记精度。

| 关键字 | 含义 | 平台用途 |
|---|---|---|
| `OBJECT` | 目标名 | `target_name`，按名检索 |
| `CTYPE1/2, CRVAL1/2, CRPIX1/2, CD*_*`（或 `CDELT`/`PC`） | WCS | `s_ra`、`s_dec`、`s_fov`；锥形检索 |
| `DATE-OBS`, `DATE-END`, `MJD-OBS`, `MJD-END`, `DATE-AVG`, `TIMESYS='UTC'` | 首帧开始、末帧结束、加权中点 | `t_min`、`t_max`；保护期起算 |
| `EXPTIME` / `TOTEXP` / `NCOMBINE` | 单帧曝光 / 总曝光 / 叠加帧数 | `t_exptime`、`t_resolution` |
| `FILTER` | 滤镜名 | `em_min/em_max`（查表，认不出按 400–700 nm 记并标 `em_guessed`） |
| `TELESCOP`, `INSTRUME`, `FOCALLEN`, `XPIXSZ` | 设备 | `instrument_name`；无 WCS 时估算像素尺度 |
| `SITELAT`, `SITELONG` | 站点坐标 | 站点登记为准，FITS 中的值仅作参考 |
| `QCSTATUS`, `NINPUT`, `NREJECT`, `FWHMMED`, `ALIGNRMS`, `CALBIAS/CALDARK/CALFLAT` | 质量标记 | `qc_status`、`s_resolution` |
| `ROWORDER`, `BAYERPAT` | 行序、拜耳相位（业余设备最常出错的两项） | 内核读写时校正 |
| `HISTORY` | 每一步处理及参数 | 可复现：同输入同参数逐位一致 |

没有 WCS 时，退到望远镜指向（`RA`/`DEC` 或 `OBJCTRA`/`OBJCTDEC`），并在 `rb_pos_source = pointing` 中标明。

## 3. 测光点（L3）

字段对齐 AAVSO 扩展格式的核心列：时间（`mjd` 或 `jd`，UTC，曝光中点）、`mag`、`err`、`filter`、`comp`（比较星）、`check`（检验星），可选 `dataset_id` 指向来源数据。
下一版由内核逐帧差分测光自动产出，并给出 BJD_TDB。

## 4. 元数据模型

平台对外按 IVOA ObsCore 1.1 发布（列定义见 `server/obscore.mjs` 的 `OBSCORE_FIELDS`），扩展列以 `rb_` 开头：`rb_station_id`、`rb_campaign_id`、`rb_filter`、`rb_n_combine`、`rb_qc_status`、`rb_license`、`rb_pos_source`。

## 5. 待定

- 原始帧（L0）是否、何时入网：存储成本与价值待评估，可能只对任务数据开放。
- 射电：SigMF（IQ 录制）与 SDFITS（单天线谱线）的最小必填字段。
- 比较星序列的统一来源（AAVSO VSP / APASS / Gaia 合成测光）。
