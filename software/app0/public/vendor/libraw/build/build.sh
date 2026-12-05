#!/bin/sh
# 从 LibRaw 官方源码构建 libraw.mjs + libraw.wasm（单线程、无 SharedArrayBuffer）。
# 用法：sh build.sh <LibRaw-0.22.3 源码目录> <输出目录>
# 源码：https://www.libraw.org/data/LibRaw-0.22.3.tar.gz
#       sha256 789f3c33466210a1a0907f747a97c715d21bbf4af712f257fcbbd90111b227e4
# 工具：Emscripten 6.0.13（Homebrew emscripten 6.0.13）
set -e
SRC=$(cd "$1" && pwd); OUT=$(cd "$2" && pwd); HERE=$(cd "$(dirname "$0")" && pwd)
OBJ="$OUT/.obj"; mkdir -p "$OBJ"
FLAGS="-O3 -fwasm-exceptions -DLIBRAW_NOTHREADS -DUSE_ZLIB -DNO_LCMS -DNO_JASPER -DNO_JPEG -sUSE_ZLIB=1 -I$SRC -w"
OBJS=""
for o in $(sed -n '/^LIB_OBJECTS=/,/^$/p' "$SRC/Makefile.dist" | tr ' \\' '\n\n' | grep '^object/.*\.o$'); do
  n=$(basename "$o" .o)
  f=$(find "$SRC/src" -name "$n.cpp" | head -1)
  [ -n "$f" ] || { echo "missing $n.cpp"; exit 1; }
  [ "$OBJ/$n.o" -nt "$f" ] || em++ $FLAGS -c "$f" -o "$OBJ/$n.o" &
  OBJS="$OBJS $OBJ/$n.o"
  [ $(jobs -p | wc -l) -lt 8 ] || wait
done
wait
emcc $FLAGS -c "$HERE/glue.c" -o "$OBJ/glue.o"
em++ $FLAGS $OBJS "$OBJ/glue.o" -o "$OUT/libraw.mjs" \
  -sMODULARIZE=1 -sEXPORT_ES6=1 -sENVIRONMENT=web,worker,node -sALLOW_MEMORY_GROWTH=1 -sMAXIMUM_MEMORY=4GB \
  -sINITIAL_MEMORY=64MB -sSTACK_SIZE=2MB -sFILESYSTEM=0 -sEXPORT_NAME=createLibRaw \
  -sEXPORTED_FUNCTIONS=_malloc,_free,_lr_open,_lr_close,_lr_info,_lr_raw,_lr_color3,_lr_color4,_lr_strerror,_lr_version \
  -sEXPORTED_RUNTIME_METHODS=HEAPU8,HEAPU16,HEAP32,UTF8ToString
rm -rf "$OBJ"
echo built "$OUT/libraw.mjs" "$OUT/libraw.wasm"
