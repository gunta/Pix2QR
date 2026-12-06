#!/usr/bin/env python3
"""Export fused SPAN-ch48 x4 weights from ONNX to a compact P2SR FP16 binary.

Format ("P2SR" v1):
  0..4   magic "P2SR"
  4..8   u32 LE version = 1
  8..12  u32 LE scale = 4
  12..16 u32 LE channels = 48
  16..   22 layers in execution order, each:
           weight as f16 LE in [out_c, in_c, k, k] row-major order
           bias   as f32 LE in [out_c] order
Layers:
  0:      conv_1       [48,   3, 3, 3]
  1..18:  block_{1..6}.c{1,2,3}_r  [48, 48, 3, 3]
  19:     conv_2       [48,  48, 3, 3]
  20:     conv_cat     [48, 192, 1, 1]
  21:     upsampler.0  [48,  48, 3, 3]
"""
import gzip
import struct
import sys
from pathlib import Path
import numpy as np
import onnx
from onnx import numpy_helper

LAYER_NAMES = (
    ["conv_1.conv"]
    + [f"block_{b}.c{c}_r.conv" for b in range(1, 7) for c in (1, 2, 3)]
    + ["conv_2.conv", "conv_cat", "upsampler.0"]
)


def export(onnx_path: Path, out_path: Path) -> None:
    model = onnx.load(str(onnx_path))
    inits = {init.name: numpy_helper.to_array(init) for init in model.graph.initializer}

    buf = bytearray()
    buf += b"P2SR"
    buf += struct.pack("<III", 1, 4, 48)

    total_w = 0
    total_b = 0
    for name in LAYER_NAMES:
        w = inits[f"{name}.weight"].astype(np.float32)
        b = inits[f"{name}.bias"].astype(np.float32)
        w16 = np.clip(w, -65504.0, 65504.0).astype("<f2")
        b32 = b.astype("<f4")
        buf += w16.tobytes()
        buf += b32.tobytes()
        total_w += w16.size
        total_b += b32.size

    out_path.parent.mkdir(parents=True, exist_ok=True)
    out_path.write_bytes(buf)
    gz = len(gzip.compress(buf, compresslevel=9))
    print(f"Wrote {out_path}: {len(buf):,} B raw, {gz:,} B gzip ({total_w:,} f16 weights + {total_b:,} f32 biases)")


if __name__ == "__main__":
    src = Path(sys.argv[1])
    dst = Path(sys.argv[2])
    export(src, dst)
