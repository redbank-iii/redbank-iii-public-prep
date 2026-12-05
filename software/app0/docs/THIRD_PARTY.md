# 第三方组件

0号App 的源码是 MIT 协议。下列第三方组件**不在** MIT 源码里，以独立文件形式随站点发布。

## LibRaw（相机 RAW 解码）

- 位置：`public/vendor/libraw/`（`libraw.mjs` + `libraw.wasm`，以及许可证文本与来源说明 `SOURCE.md`）
- 版本：LibRaw 0.22.3，从官方源码包自行编译为 WebAssembly（源码未修改；构建脚本与胶水层在 `public/vendor/libraw/build/`）
- 许可证：LibRaw 为 LGPL-2.1 / CDDL-1.0 双协议，本发行选用 **LGPL-2.1**。静态链接的 zlib（zlib 许可）、Emscripten 运行库（MIT / UIUC；libc++ 为 Apache-2.0 WITH LLVM-exception）。
- 使用方式：内核 `public/kernel/formats/raw.js` 只在用户打开 CR2/CR3/NEF/ARW/RAF/ORF/RW2/PEF 等相机 RAW 时**按需动态加载**（`import()`），
  通过一组很小的 C 接口（见 `SOURCE.md`）取出未去马赛克的 CFA 原始数据与元数据。没有任何 LibRaw 代码被拷进 MIT 源码；
  替换成别的同接口构建（例如用户自行修改后重编译的 LibRaw）不需要改动其它文件。
- 不用 LibRaw 的格式：FITS、压缩 FITS（.fz）、XISF、TIFF、DNG（无压缩 / 无损 JPEG / Deflate）、SER、AVI 均为自研解码；
  DNG 只有在自研解码器遇到不支持的变体时才回退到 LibRaw。

## 测试用样本（不进 git，不随站点发布）

- 相机 RAW 样本：<https://raw.pixls.us/>（Canon CR2/CR3、Nikon NEF、Sony ARW、Fujifilm RAF ×2、Olympus ORF、Panasonic RW2、Pentax PEF/DNG 等 15 个，下载到 `test/out/raw-samples/`）。每个文件按站点索引里的 sha256 核对许可，全部为 CC0；非 CC0 的样本不用于测试。
- 参考实现（仅测试时在本机 Python venv 里使用，不随站点发布）：rawpy（LibRaw 的 Python 绑定，MIT）、astropy（BSD-3）、tifffile（BSD-3）、PyAV（BSD-3）。XISF 与 SER 测试样本按规范手写生成，不依赖第三方库。
