# 第三红岸 Redbank III

开源的分布式小望远镜观测网络：把散落各地的小望远镜，连成一台大望远镜。

## 目录

| 路径 | 内容 |
|---|---|
| [docs/项目定位与时间线.md](docs/项目定位与时间线.md) | 项目定位、时间线、当前状态 |
| [reports/astronomy-software-review-17.md](reports/astronomy-software-review-17.md) | 17 款常用天文软件实测报告 |
| [software/app0/](software/app0/) | 0号App：浏览器端出片内核、平台服务、Python 客户端 |
| [software/redbank-auto/](software/redbank-auto/) | 观测节点整夜无人值守观测软件（INDI / ASCOM Alpaca） |
| [software/redbank-sim/](software/redbank-sim/) | 谐波赤道仪交互 3D 讲解单页 |
| [docs/redbank-cad.md](docs/redbank-cad.md) | 节点 CAD 模型库（链接） |
| [hardware/谐波赤道仪-BOM与选型.md](hardware/谐波赤道仪-BOM与选型.md) | 自制谐波赤道仪 BOM、选型与成品对比 |
| [hardware/开源赤道仪对比与许可证.md](hardware/开源赤道仪对比与许可证.md) | 开源赤道仪方案对比与许可证分析 |

## 许可

- 代码（`software/` 下的源码）：[MIT](LICENSE)。
- 文档（`docs/`、`reports/`、`hardware/` 及各 README）：[CC BY 4.0](LICENSE-docs)。
- 第三方组件保留各自许可证：`software/app0/public/vendor/libraw/`（LibRaw，LGPL-2.1 / CDDL-1.0），`software/redbank-sim/redbank-eq.html` 内嵌 three.js（MIT）。
- 本仓库引用的 GPL-3.0 等项目（E_stars、OnStepX 等）只给出链接，未复制其文件。
