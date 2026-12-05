# LibRaw（WebAssembly 构建）· 来源说明

本目录是**独立、可替换**的第三方组件，不属于 0号App 的 MIT 源码。内核（`public/kernel/formats/raw.js`）
只在用户打开相机 RAW 时用 `import()` 动态加载 `libraw.mjs`，并通过下面这组 C 接口调用：

`lr_open(buf, size, *err) / lr_info(lr) → JSON / lr_raw(lr) / lr_close(lr) / lr_strerror(code) / lr_version()`
（另有 `_malloc/_free`、`HEAPU8/HEAPU16/HEAP32/UTF8ToString`）。任何导出同样接口的 LibRaw 构建都可以直接替换这两个文件。

| 文件 | 说明 | 许可证 |
|---|---|---|
| `libraw.wasm` | LibRaw 0.22.3 + 胶水层，Emscripten 编译 | LibRaw：LGPL-2.1 或 CDDL-1.0（本发行选用 **LGPL-2.1**）；静态链接 zlib 1.3.2（zlib 许可）及 Emscripten 运行库（musl libc：MIT；libc++/libc++abi：Apache-2.0 WITH LLVM-exception） |
| `libraw.mjs` | Emscripten 生成的加载器 | Emscripten：MIT / UIUC |
| `build/glue.c` | 胶水层源码（本项目编写，只调用 LibRaw 公开 C API） | MIT |
| `build/build.sh` | 可复现构建脚本 | MIT |
| `LICENSE.LGPL`、`LICENSE.CDDL`、`COPYRIGHT` | LibRaw 官方许可证文本（原样拷贝自源码包） | — |
| `LICENSE.zlib` | zlib 许可证文本 | — |

## 来源与版本（锁定）

- LibRaw 官方源码包：<https://www.libraw.org/data/LibRaw-0.22.3.tar.gz>
  - sha256 `789f3c33466210a1a0907f747a97c715d21bbf4af712f257fcbbd90111b227e4`
  - 源码**未作任何修改**。
- 编译器：Emscripten 6.0.13（Homebrew `emscripten` 6.0.13）；zlib 为 Emscripten 官方 port（zlib 1.3.2）。
- 编译选项：`-O3 -fwasm-exceptions -DLIBRAW_NOTHREADS -DUSE_ZLIB -DNO_LCMS -DNO_JASPER -DNO_JPEG`，
  单线程（不需要 SharedArrayBuffer / COOP/COEP），不含文件系统。不含 libjpeg，因此不支持有损 JPEG 压缩的 DNG（其它格式不受影响）。
- 产物校验：
  - `libraw.wasm` sha256 `3e6981ae3246d1a672f3c3cade19d6376668eff41159302c24427835c0c97ef8`
  - `libraw.mjs`  sha256 `28f3644ece30d35f511799497a58999c2019433c002e4eb5f9ca338ec1a6f1e3`

## 重新构建 / 替换（LGPL-2.1 第 6 条）

```sh
curl -LO https://www.libraw.org/data/LibRaw-0.22.3.tar.gz && tar xzf LibRaw-0.22.3.tar.gz
mkdir out && sh public/vendor/libraw/build/build.sh LibRaw-0.22.3 out
cp out/libraw.mjs out/libraw.wasm public/vendor/libraw/
```

用户可以用自己修改过的 LibRaw 按同样方式重建并替换这两个文件，0号App 的其余代码无需改动。
