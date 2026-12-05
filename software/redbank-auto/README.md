# redbank-auto · 第三红岸节点无人值守观测

一整夜无人值守地完成以下流程：按可见性排目标 → 指向 → 底片解算并校正 → 按计划拍摄 → 用星点数判云，变天就停拍（停跟踪，久了回停放位）→ 出错时自己恢复，或安全停机 → 第二天早上做差分测光，出光变曲线和 AAVSO 文件，并生成夜间报告。

第一套节点：AZ-GTi（赤道模式）+ Mac mini + ZWO ASI585MC + 佳能 EF 50/1.8。

## 快速开始（本机模拟）

```bash
uv venv --python 3.12 .venv && uv pip install --python .venv/bin/python numpy scipy astropy astroquery photutils matplotlib pyyaml sep batman-package setuptools
# 索引（50mm 视场 12.7°×7.2°）：data/index/index-4113..4119.fits，取自 data.astrometry.net/4100/
.venv/bin/python -m redbank_auto plan --date 2026-11-30                       # 只看计划
.venv/bin/python -m redbank_auto sim-night --date 2026-11-30 --factor 20 \
        --scenario sim/scenario_night.yaml                                   # 模拟整夜（约 35 分钟）
.venv/bin/python -m redbank_auto validate-tess                               # TESS 公开数据验证测光
.venv/bin/python tests/test_alpaca_path.py                                   # Alpaca 设备路径自检
```

产物在 `runs/<夜>/`：`night.log`（可读日志）、`night.jsonl`（结构化事件）、`frames.jsonl`、`REPORT.md`（夜间报告）、`products/`（光变曲线图、CSV、AAVSO Extended 和 AAVSO Exoplanet 文件）。

## 结构

| 模块 | 作用 |
|---|---|
| `planner.py` | 暗夜窗口（太阳 < −12°）、高度 > 25°、月距；食双星/凌星按星历算出事件窗口，优先排入，空档用监测目标填满 |
| `devices/` | `Mount` / `Camera` 接口；`indi_devices.py`（自写纯 Python INDI 客户端 `indi.py`），`alpaca.py`（ASCOM Alpaca REST） |
| `astrometry.py` | 用 solve-field 离线解算，带位置和比例尺提示，失败时退回盲解 |
| `observatory.py` | 状态机 STARTUP → WAIT_DARK → SLEW/CENTER → EXPOSE ⇄ WEATHER_HOLD → PARKED_HOLD → SHUTDOWN，异常进入 SAFE_STOP |
| `quality.py` | sep 测星数、FWHM、背景；彩色相机取绿通道 |
| `photometry.py` | 孔径测光、集合比较星（逐颗剔除变星和噪声大的星）、检验星、气团、BJD/HJD；batman 凌星拟合；Kwee–van Woerden 极小时刻；BLS；AAVSO 导出 |
| `morning.py` / `report.py` | 早晨流水线和夜间报告 |
| `sim.py`, `sim/` | 模拟器总控：INDI 模拟器 + 「世界」（云、变星注入、故障注入）；`sim/bin/gsc` 替身把 Tycho-2 星表交给相机模拟器 |

**指向校正**：先试 sync；如果赤道仪不接受 sync，就改用偏移 goto（记住偏移量，后续目标沿用），最多迭代 3 次，误差小于 10′ 视为居中。拍摄时每帧都解算，视场漂移超过 20′ 就重新居中。

**判云**：每个目标前 3 帧星数的中位数作基线；连续 2 帧低于基线 40%，就停拍并停跟踪。每 10 分钟回到目标试拍一帧，星数恢复到基线 70% 以上就恢复拍摄并重新居中。停拍超过 30 分钟就回停放位，此后每 20 分钟解除停放试拍一次。

**故障恢复**（逐级升级）：重试 → 断开并重连设备 → 重连 INDI 服务器 → 连续 6 次失败、连续 3 个目标拿不到数据或出现未知异常时，进入 SAFE_STOP：停止运动、停跟踪、停放、断开。早晨流水线照常处理已拍到的数据。

## 接真机

先改 `configs/site_*.yaml`（坐标、最低高度、停放位）和 `configs/equipment_node1.yaml`，然后运行：

```bash
.venv/bin/python -m redbank_auto night            # 今晚；日志和产物在 runs/night-<日期>/，天亮后自动出报告
```

### 路线 A：INDI（推荐）

1. 赤道仪：AZ-GTi 切到 EQ 模式（SynScan App 里设定，或换 EQ 固件），极轴大致对准，停放位 = 配重朝下、镜头指向极点或西方地平（与 `site.park` 一致）。驱动用 KStars.app 自带的 `indi_azgti_telescope`（EQMod 内核，设备名 `AZ-GTi`）：
   - WiFi 直连：Mac mini 连 AZ-GTi 热点，在 Connection 页选 UDP，填 `192.168.4.1:11880`；
   - 或用 USB 串口线（波特率 115200）。
2. 相机：本机 KStars 3.8.5（macOS 版）**没带** `indi_asi_ccd`。可以从 indi-3rdparty 编译 `indi-asi`（ZWO 提供 macOS arm64 SDK），或在旁边一台 Linux（如树莓派、StellarMate）上跑 `indiserver indi_asi_ccd`，Mac mini 远程连过去（`night --host <ip>`）。
3. 启动：`/Applications/KStars.app/Contents/MacOS/indiserver indi_azgti_telescope indi_asi_ccd`，并把配置改成 `mount.indi_device: AZ-GTi`、`camera.indi_device: ZWO CCD ASI585MC`。
4. 首次连接后在 INDI 控制面板保存一次站点坐标和停放位（`TELESCOPE_PARK_OPTION` → Write data）。

### 路线 B：ASCOM Alpaca

把 `mount.driver` 和 `camera.driver` 改为 `alpaca`，填 `alpaca.host/port/device_number`。

- 赤道仪：SynScan App（Windows 或 Android）开启 Alpaca 服务，或用 ASCOM Remote / GS Server。程序会读取 `equatorialsystem`，自动在 JNow 和 J2000 之间换算。
- 相机：任何 Alpaca 相机服务都可以；图像优先用 ImageBytes 传输，彩色相机取 G 平面。
- 现状：Alpaca 路径只对自写的测试桥（`tests/alpaca_bridge.py`，背后接 INDI 模拟器）跑通过（goto、曝光、解算、sync、停放），**还没有接过 SynScan 实机**。INDI 2.2.5 自带的 `indi_alpaca_server` 读不到模拟器的驱动接口类型，不会建桥，所以没用它。

### 第一个真实夜晚前要做的

- 用 `plan --date` 核对计划；更新事件星历（食双星查 AAVSO VSX，凌星查 ExoClock / Exoplanet Watch），老星历可能偏几分钟。
- 晴夜先手动拍几帧，确认星数基线，再按实际调 `weather.cloud_ratio`；城市天光下 50mm 镜头大约能测到 V≈10。
- 用实测 FWHM 调测光孔径（`morning.py` 里 r=4 px）；ASI585MC 的 OSC 绿通道在 AAVSO 里记为 TG。
- 平场和暗场由 0号内核负责；在 `frames/` 的裁切图进入测光前接上 0号内核的校准即可（接口：读入 FITS，输出同名校准帧）。
- 磁盘：真机配置里每帧都保留整帧（`keep_full_every=1`），60 s 曝光一夜约 10 GB。

## 验证结果

- **模拟整夜**：见 `runs/sim-2026-11-30/REPORT.md` 和 `night.log`。场景包括 1° 指向误差、两段云（一段只停拍，一段转停放）、相机驱动崩溃、相机卡死 12 分钟、赤道仪掉线、INDI 服务器宕机 5 分钟。目标星注入了 WASP-33 b 的凌星信号，早晨流水线要把它找回来。
- **公开数据**：`runs/validate-tess/VALIDATION.md`，TESS 第 41 扇区 HD 189733 b，周期、深度、几何参数和中心时刻与文献对照。

## 已知局限

- 赤道仪掉线只有在下一次发赤道仪指令时才会发现（整夜模拟里 20:20 注入的掉线，到 20:45 服务器宕机重连时才一并恢复）；真机上应在每帧之间轮询一次赤道仪的连接状态。
- 模拟器的 PSF 是整数像素截断的高斯，目标星 V≈8 的逐帧散布约 5 mmag，所以模拟夜的凌星拟合误差偏大（WASP-33 b 深度 1.01±0.33%，注入值 1.14%；O−C +10±5 min）。

- 模拟器只加读出噪声，不加光子噪声，所以模拟数据的测光精度偏乐观；真实精度以 TESS 验证为准。
- 模拟器的时间是加速的，但赤道仪转动是真实速度（20 倍速时，一次 1° 转动相当于几分钟）。
- 用到的星历和文献参数写在 `configs/targets.yaml` 和 `validate_tess.py` 里，注明了出处。
