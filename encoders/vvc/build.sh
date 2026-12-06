#!/usr/bin/env bash
# Rebuild p2q_vvc.wasm (VVenC) and p2q_vvdec.wasm (VVdeC) for QV IMAGE format 5
# from pinned sources: standalone wasm, one thread, no JS glue. The wasm is
# committed, so CI and app builds do not need this toolchain. Rerun after
# changing a .c file, a patch or a pin; rerun `templates` only with a new VVenC
# (a changed table needs new template ids, see FORMAT5.md).
#
#   build.sh [native|templates|wasm|all]      default: wasm
#
# Pins (2026-12-03): VVenC master 5f597cc (what codec lab B ran; still the head of
# master on this date), VVdeC master ee4f539 (lab B's decoder; head of master).
# Emscripten 7.0.1, as encoders/av1/build.sh pins.
#
# Outputs, next to this script:
#   p2q_vvc.wasm, p2q_vvdec.wasm   wasm SIMD128 (VVenC/VVdeC x86 intrinsics through SIMDe)
#   p2q_vvc_templates.h            SPS/PPS templates (`templates`), from a native build
set -euo pipefail

here="$(cd "$(dirname "$0")" && pwd)"
work="${P2Q_BUILD_DIR:-${XDG_CACHE_HOME:-$HOME/.cache}/pix2qr-vvc}"
jobs="${JOBS:-4}"
log="$work/build.log"
VVENC_COMMIT=5f597cc3e664b9907b1ae2222e80fdeae1fb424c
VVDEC_COMMIT=ee4f53990b326b770aa9b372837efec78f9e4db6
EMSDK_VERSION=7.0.1
what="${1:-wasm}"
mkdir -p "$work"

checkout() {  # name url commit
  local name=$1 url=$2 commit=$3
  [[ -d "$work/$name-git" ]] || git clone -q "$url" "$work/$name-git"
  if [[ ! -d "$work/$name-${commit:0:7}" ]]; then
    git -C "$work/$name-git" fetch -q origin "$commit"
    git -C "$work/$name-git" worktree add -q --detach "$work/$name-${commit:0:7}" "$commit"
  fi
  test "$(git -C "$work/$name-${commit:0:7}" rev-parse HEAD)" = "$commit"
}
checkout vvenc https://github.com/fraunhoferhhi/vvenc "$VVENC_COMMIT"
checkout vvdec https://github.com/fraunhoferhhi/vvdec "$VVDEC_COMMIT"
vvenc_src="$work/vvenc-${VVENC_COMMIT:0:7}"
vvdec_src="$work/vvdec-${VVDEC_COMMIT:0:7}"

# VVenC: patches/vvenc-*.patch (wasm SIMD build fix), applied to a copy so the
# pinned checkout stays clean. Native code paths are unchanged by them.
vvenc_patched="$work/vvenc-${VVENC_COMMIT:0:7}-p2q"
if [[ ! -d "$vvenc_patched" ]]; then
  cp -R "$vvenc_src" "$vvenc_patched"
  for patch in "$here"/patches/vvenc-*.patch; do patch -s -d "$vvenc_patched" -p1 <"$patch"; done
fi
# VVdeC: wasm builds need it without -pthread and without its embind bindings
# (lab B's changes), so build both flavours from a patched copy.
vvdec_patched="$work/vvdec-${VVDEC_COMMIT:0:7}-p2q"
if [[ ! -d "$vvdec_patched" ]]; then
  cp -R "$vvdec_src" "$vvdec_patched"
  sed -i '' 's/add_compile_options( -pthread )//' "$vvdec_patched/CMakeLists.txt"
  : > "$vvdec_patched/source/Lib/vvdec/wasm_bindings.cpp"
fi

cmake_lib() {  # builddir srcdir target [cmake args...]
  local b=$1 src=$2 target=$3
  shift 3
  # Keep artefacts in the build dir: the default writes them into the source tree.
  set -- "$@" -DVVENC_TOPLEVEL_OUTPUT_DIRS=OFF -DVVDEC_TOPLEVEL_OUTPUT_DIRS=OFF
  ${CMAKE_WRAP[@]+"${CMAKE_WRAP[@]}"} cmake -S "$src" -B "$b" -G Ninja -DCMAKE_BUILD_TYPE=Release -DBUILD_SHARED_LIBS=OFF "$@" >>"$log" 2>&1
  ninja -C "$b" -j "$jobs" "$target" >>"$log" 2>&1
}

native() {  # [extra cflags]; NOFMA=1 builds VVenC with -ffp-contract=off (see below)
  CMAKE_WRAP=()
  local suffix="" fma=OFF
  if [[ "${NOFMA:-0}" == 1 ]]; then suffix=-nofma; fma=ON; fi
  cmake_lib "$work/build-vvenc-native$suffix" "$vvenc_patched" vvenc -DVVENC_LIBRARY_ONLY=ON -DVVENC_ENABLE_LINK_TIME_OPT=OFF \
    -DVVENC_FFP_CONTRACT_OFF=$fma
  cmake_lib "$work/build-vvdec-native" "$vvdec_patched" vvdec -DVVDEC_ENABLE_LINK_TIME_OPT=OFF
  local inc=(-I"$here" -I"$vvenc_src/include" -I"$work/build-vvenc-native$suffix" -I"$vvdec_src/include" -I"$work/build-vvdec-native")
  local libs=("$(find "$work/build-vvenc-native$suffix" -name libvvenc.a | head -1)"
              "$(find "$work/build-vvdec-native" -name libvvdec.a | head -1)")
  c++ -O2 -x c "$here/p2q_vvc_cli.c" "$here/p2q_vvc.c" "$here/p2q_vvdec.c" "$here/p2q_vvc_fmt.c" \
    "${inc[@]}" "$@" -x none "${libs[@]}" -lpthread -o "$work/p2q_vvc$suffix$([[ $# -gt 0 ]] && echo -notpl || true)"
}

templates() {
  native -DP2Q_VVC_NO_TEMPLATES
  node "$here/make-templates.mjs" "$work/p2q_vvc-notpl" >"$here/p2q_vvc_templates.h"
  native
}

wasm() {
  # shellcheck disable=SC1091
  source "${EMSDK_DIR:-$HOME/.cache/emsdk}/emsdk_env.sh" >/dev/null 2>&1
  emcc --version | head -1 | grep -q "$EMSDK_VERSION"
  CMAKE_WRAP=(emcmake)
  for flavor in simd; do
    local simd=$([[ $flavor == simd ]] && echo ON || echo OFF)
    local flags="-O3 -fwasm-exceptions$([[ $flavor == simd ]] && echo ' -msimd128' || true)"
    local eb="$work/build-vvenc-wasm-$flavor" db="$work/build-vvdec-wasm-$flavor"
    cmake_lib "$eb" "$vvenc_patched" vvenc -DVVENC_LIBRARY_ONLY=ON -DVVENC_ENABLE_LINK_TIME_OPT=OFF \
      -DVVENC_ENABLE_X86_SIMD=$simd -DVVENC_ENABLE_ARM_SIMD=OFF \
      -DCMAKE_C_FLAGS="$flags" -DCMAKE_CXX_FLAGS="$flags"
    cmake_lib "$db" "$vvdec_patched" vvdec -DVVDEC_ENABLE_X86_SIMD=$simd -DVVDEC_ENABLE_LINK_TIME_OPT=OFF \
      -DCMAKE_C_FLAGS="$flags" -DCMAKE_CXX_FLAGS="$flags"
    local suffix=$([[ $flavor == simd ]] && true || echo -scalar)
    local link=(--no-entry -sSTANDALONE_WASM=1 -sFILESYSTEM=0 -sALLOW_MEMORY_GROWTH=1
                -sINITIAL_MEMORY=33554432 -sSTACK_SIZE=4194304)
    local obj="$work/obj-wasm-$flavor"
    mkdir -p "$obj"
    for c in p2q_vvc p2q_vvc_fmt; do
      emcc $flags -I"$here" -I"$vvenc_src/include" -I"$eb" -c "$here/$c.c" -o "$obj/$c.o"
    done
    emcc $flags -I"$here" -I"$vvdec_src/include" -I"$db" -c "$here/p2q_vvdec.c" -o "$obj/p2q_vvdec.o"
    em++ $flags "$obj/p2q_vvc.o" "$obj/p2q_vvc_fmt.o" "$(find "$eb" -name libvvenc.a | head -1)" \
      -o "$here/p2q_vvc$suffix.wasm" "${link[@]}" -sEXPORTED_FUNCTIONS=_p2q_vvc_encode,_malloc,_free
    em++ $flags "$obj/p2q_vvdec.o" "$obj/p2q_vvc_fmt.o" "$(find "$db" -name libvvdec.a | head -1)" \
      -o "$here/p2q_vvdec$suffix.wasm" "${link[@]}" \
      -sEXPORTED_FUNCTIONS=_p2q_vvc_decode,_p2q_vvc_dims,_p2q_vvc_decode_annexb,_malloc,_free
    for f in "$here/p2q_vvc$suffix.wasm" "$here/p2q_vvdec$suffix.wasm"; do
      echo "$(basename "$f"): $(wc -c <"$f") bytes, $(gzip -9c "$f" | wc -c) gzip, $(brotli -c -q 11 "$f" | wc -c) brotli"
    done
  done
}

# Native twin: NOFMA=1 builds VVenC with -ffp-contract=off. wasm has no FMA, so only
# that twin's bytes equal the wasm build's (the default arm64 build fuses multiply-adds
# in VVenC's floating-point RD costs and can pick another, equally valid, bitstream).
case "$what" in
  native) NOFMA=1 native ;;
  templates) templates ;;
  wasm) wasm ;;
  all) templates; wasm ;;
  *) echo "usage: build.sh [native|templates|wasm|all]" >&2; exit 2 ;;
esac
