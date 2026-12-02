#!/usr/bin/env bash
# Rebuild p2q_av1.wasm from pinned sources. The wasm is committed, so CI and
# app builds do not need this toolchain. Rerun after changing p2q_av1.c or a pin.
#
# Pins (2026-12-02): libaom v3.15.3 (latest release; main at 002b63c3f^ gave
# byte-identical output at speed 0 and slightly lower scores at speeds 2 and 6),
# Emscripten 7.0.1.
set -euo pipefail

AOM_TAG=v3.15.3
AOM_COMMIT=b141d9c45db236335351c8a4b2a14b3ade27c937
EMSDK_VERSION=7.0.1

here="$(cd "$(dirname "$0")" && pwd)"
work="${P2Q_BUILD_DIR:-${XDG_CACHE_HOME:-$HOME/.cache}/pix2qr-av1}"
mkdir -p "$work"

if [[ ! -d "$work/emsdk" ]]; then
  git clone --depth 1 https://github.com/emscripten-core/emsdk.git "$work/emsdk"
fi
"$work/emsdk/emsdk" install "$EMSDK_VERSION" >/dev/null
"$work/emsdk/emsdk" activate "$EMSDK_VERSION" >/dev/null
# shellcheck disable=SC1091
source "$work/emsdk/emsdk_env.sh" >/dev/null 2>&1

if [[ ! -d "$work/aom" ]]; then
  git clone --depth 1 --branch "$AOM_TAG" https://aomedia.googlesource.com/aom "$work/aom"
fi
test "$(git -C "$work/aom" rev-parse HEAD)" = "$AOM_COMMIT"

# setjmp/longjmp use wasm exception handling so the module needs no JS glue.
flags="-O3 -msimd128 -sSUPPORT_LONGJMP=wasm"
cmake -S "$work/aom" -B "$work/aom-wasm" -G Ninja \
  -DCMAKE_TOOLCHAIN_FILE="$EMSDK/upstream/emscripten/cmake/Modules/Platform/Emscripten.cmake" \
  -DCMAKE_BUILD_TYPE=Release -DAOM_TARGET_CPU=generic \
  -DCONFIG_AV1_DECODER=0 -DCONFIG_MULTITHREAD=0 -DCONFIG_RUNTIME_CPU_DETECT=0 \
  -DCONFIG_AV1_HIGHBITDEPTH=1 -DCONFIG_TUNE_BUTTERAUGLI=0 -DCONFIG_TUNE_VMAF=0 \
  -DCONFIG_WEBM_IO=0 -DENABLE_DOCS=0 -DENABLE_EXAMPLES=0 -DENABLE_TESTS=0 -DENABLE_TOOLS=0 \
  -DCMAKE_C_FLAGS="$flags" -DCMAKE_CXX_FLAGS="$flags" >/dev/null
ninja -C "$work/aom-wasm" aom >/dev/null

# STANDALONE_WASM leaves only five WASI/env imports, which the SDK stubs.
# libaom's RD search keeps large arrays on the stack below speed 6.
emcc $flags -I"$work/aom" -I"$work/aom-wasm" "$here/p2q_av1.c" "$work/aom-wasm/libaom.a" \
  -o "$here/p2q_av1.wasm" --no-entry -sSTANDALONE_WASM=1 -sFILESYSTEM=0 \
  -sEXPORTED_FUNCTIONS=_p2q_av1_encode,_malloc,_free \
  -sALLOW_MEMORY_GROWTH=1 -sINITIAL_MEMORY=16777216 -sSTACK_SIZE=4194304
echo "wrote $here/p2q_av1.wasm ($(wc -c <"$here/p2q_av1.wasm") bytes)"
