# 红岸观测网（第三红岸 · Redbank III）

**把散落各地的小望远镜，连成一台大望远镜。**

- **出片**（0号内核）：在浏览器里把一晚的天文照片校准、对齐、叠加，输出带 WCS 和完整处理记录的线性 FITS。零安装，原始帧从不上传。
- **入网**：一键把叠加结果贡献到网络。标准 FITS + IVOA ObsCore 元数据，默认 CC BY 4.0，可设保护期。
- **接力**：研究者发起观测任务（变星、凌星、暂现源、巡天、星野），站点加入；任务页显示多站时间覆盖和光变曲线。
- **检索**：SIA2（PyVO / TOPCAT 直接用）、JSON API、Python 客户端（`clients/python`，astroquery 风格）。

愿景和路线见 [docs/VISION.md](docs/VISION.md)。

## 快速开始

```bash
node server/index.mjs          # http://127.0.0.1:8787/  （数据存在 ./var）
node server/seed.mjs           # 可选：放几个示例任务
node --test test/unit.mjs test/calib.mjs test/server.mjs
```

只要出片、不要网络时，`public/` 仍可单独静态部署（如 Vercel）；平台页面会提示"服务没连上"。页面和服务分开部署时，在 `public/ui/config.js` 里设 `API_BASE`。

## 目录

| 路径 | 内容 |
|---|---|
| `public/kernel/` | 0号处理内核（纯 ES 模块，浏览器 Worker 与 Node 共用）—— 见 `docs/PROTOCOL.md` |
| `public/app.js` | 界面与路由：`#/` 网络首页、`#/process` 出片、`#/campaigns`、`#/data`、`#/stations` |
| `public/ui/network.js` | 平台页面与"贡献到网络"弹层 |
| `server/` | 平台服务：零依赖 Node；JSON 存储（`store.mjs`）、ObsCore/VOTable（`obscore.mjs`） |
| `clients/python/` | Python 客户端 |
| `docs/` | `VISION` 愿景路线 · `API` 接口 · `DATA-SPEC` 数据约定 · `DESIGN` 视觉 · `PROTOCOL` 内核协议 · `SCORECARD` 验收 · `TESTING` 测试 |
| `test/` | 单元、校准、服务、基准、端到端测试 |

## 许可

代码 MIT。网络中的数据按各自贡献者选择的协议（默认 CC BY 4.0）。

## 公开版说明

- 本目录含代码、文档和 `public/samples/` 样片；测试数据和基准图未随仓库发布，文档和测试中出现的 `astro-trial/`、`test/full55/` 指本地试验数据目录。
- 样片所用的 NGC 2264 数据来自 [Everything Open 2026 Siril 教程](https://astropix.s3.amazonaws.com/Everything_Open_2026_Siril_Tutorial.zip)，样片由该数据处理生成。
- `public/vendor/libraw/` 为第三方 LibRaw 的 WASM 构建，许可证见该目录（LGPL-2.1 / CDDL-1.0 双许可）。
