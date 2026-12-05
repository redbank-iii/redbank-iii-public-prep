# 夜间报告 · shenzhen-node1 · 2026-11-30 夜（模拟）

- 结果：**safe stop: devices unreachable**
- 暗夜窗口（太阳 < −12°）：10:31–21:53 UTC，共 11.4 小时
- 曝光：671 帧，可用 671 帧，累计积分 7.1 小时（占暗夜 62%）
- 天气停拍：2 次，共 86 分钟；其中停放 1 次
- 设备错误：8 次，自动恢复 3 次，安全停机 1 次
- 注入故障：camera_crash, camera_hang, mount_disconnect, server_crash, camera_dead

## 计划与执行

| 目标 | 类型 | 计划 (UTC) | 帧 / 可用 | 指向误差 (′) 首次→最终 | 停拍 | 状态 |
|---|---|---|---|---|---|---|
| SS Cyg | monitor | 10:31–11:06 | 24 / 24 | 52.3 → 0.6 | 0 | done |
| WASP-33 b | event | 11:06–16:41 | 278 / 252 | 30.3 → 0.1 | 1 | done |
| Mira | monitor | 16:41–18:11 | 50 / 50 | 19.6 → 0.2 | 1 | done |
| Z UMa | monitor | 18:31–21:31 | 319 / 319 | 78.9 → 0.8 | 0 | interrupted (safe stop) |
| RZ Cas | — | 未排入：in-event visibility 77% | | | | |

![云监测与指向](products/night_monitor.png)

## 天气

- 11:43–12:06 UTC 停拍，停跟踪待机
- 17:09–18:11 UTC 停拍，转停放位
- 停拍期间试拍 5 次（星数：67, 1630, 0, 0, 0）

## 指向

- mount sync honoured; using sync
- 底片解算 13 次（居中用），平均 1.2 秒；失败 0 次
- 拍摄中逐帧解算 671 帧，视场中心偏离目标中位数 0.3′，最大 0.8′

## 错误与恢复

- 15:35:04 [world] injecting fault: camera_crash
- 15:35:04 WASP-33 b expose failed (camera driver disappeared (crash?)); recovery step 1
- 15:35:42 WASP-33 b center failed (camera driver disappeared (crash?)); recovery step 2
- 15:35:42 reconnecting devices
- 15:37:29 recovered after 2 failure(s)
- 19:10:05 [world] injecting fault: camera_hang
- 19:17:09 Z UMa expose failed (exposure timed out after 21s); recovery step 1
- 19:22:40 recovered after 1 failure(s)
- 20:20:00 [world] injecting fault: mount_disconnect
- 20:45:00 [world] injecting fault: server_crash
- 20:45:00 Z UMa expose failed (INDI connection lost); recovery step 1
- 20:45:10 Z UMa center failed (mount track failed: not connected); recovery step 2
- 20:45:10 reconnecting devices
- 20:49:03 connect attempt 1 failed: cannot connect to indiserver 127.0.0.1:7630: [Errno 61] Connection refused; retry in 5s
- 20:54:44 recovered after 2 failure(s)
- 21:15:01 [world] injecting fault: camera_dead
- 21:15:02 Z UMa expose failed (camera driver disappeared (crash?)); recovery step 1
- 21:15:39 Z UMa center failed (camera driver disappeared (crash?)); recovery step 2
- 21:15:39 reconnecting devices
- 21:16:48 Z UMa center failed (camera driver disappeared (crash?)); recovery step 3
- 21:16:48 reconnecting devices
- 21:31:04 connect attempt 1 failed: CCD Simulator: connect failed: timeout waiting for CCD Simulator.CONNECTION defined; retry in 5s
- 21:37:49 connect attempt 2 failed: CCD Simulator: connect failed: timeout waiting for CCD Simulator.CONNECTION defined; retry in 15s
- 21:44:45 connect attempt 3 failed: CCD Simulator: connect failed: timeout waiting for CCD Simulator.CONNECTION defined; retry in 30s
- 21:51:55 connect attempt 4 failed: CCD Simulator: connect failed: timeout waiting for CCD Simulator.CONNECTION defined; retry in 60s
- 21:59:36 connect attempt 5 failed: CCD Simulator: connect failed: timeout waiting for CCD Simulator.CONNECTION defined; retry in 120s
- 22:01:36 SAFE STOP: devices unreachable

## 光变曲线

### WASP-33 b（transit）

- 275/278 帧进入光变曲线；集合比较星 9 颗，检验星 TYC 2335-875-1（检验星离散 7.5 mmag）；被剔除的比较星：TYC 2335-1759-1, TYC 2335-903-1
- 凌星中心 BJD_TDB 2461375.08397 ± 5.1 min；O−C = +10.3 min
- 深度 1.010 ± 0.330%（Rp/R* = 0.1005 ± 0.0164）；残差 5154 ppm/帧
- 模拟注入真值：Rp/R* = 0.1066，中心时刻 = 星历预报（O−C = 0）
- 文件：`products/WASP-33_b_aavso_extended.txt`, `products/WASP-33_b_aavso_exoplanet.txt`, `products/WASP-33_b_lightcurve.csv`

![WASP-33 b](products/WASP-33_b_lightcurve.png)

### SS Cyg（monitor）

- 17/24 帧进入光变曲线；集合比较星 11 颗，检验星 TYC 3192-1430-1（检验星离散 5.3 mmag）；被剔除的比较星：无
- 中位星等 14.266，离散 1497.9 mmag
- 文件：`products/SS_Cyg_aavso_extended.txt`, `products/SS_Cyg_lightcurve.csv`

![SS Cyg](products/SS_Cyg_lightcurve.png)

### Mira（monitor）

- 44/50 帧进入光变曲线；集合比较星 9 颗，检验星 TYC 4690-797-1（检验星离散 13.1 mmag）；被剔除的比较星：无
- 中位星等 6.540，离散 5.8 mmag
- 文件：`products/Mira_aavso_extended.txt`, `products/Mira_lightcurve.csv`

![Mira](products/Mira_lightcurve.png)

### Z UMa（monitor）

- 319/319 帧进入光变曲线；集合比较星 7 颗，检验星 TYC 3838-554-1（检验星离散 15.7 mmag）；被剔除的比较星：无
- 中位星等 7.714，离散 12.7 mmag
- 文件：`products/Z_UMa_aavso_extended.txt`, `products/Z_UMa_lightcurve.csv`

![Z UMa](products/Z_UMa_lightcurve.png)

## 文件

- `night.log` 可读日志；`night.jsonl` 结构化事件；`frames.jsonl` 逐帧质量与解算；`plan.json` 计划；`blocks.json` 执行汇总
- `frames/<目标>/*.fits` 目标附近裁切图（Rice 压缩，含 WCS、DATE-OBS、JD-MID、AIRMASS）
